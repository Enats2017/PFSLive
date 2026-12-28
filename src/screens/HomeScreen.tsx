import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  AppState,
  ActivityIndicator,
  BackHandler,
  Modal,
  Platform,
  useWindowDimensions,
} from 'react-native';
import { Image } from 'expo-image';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Ionicons } from '@expo/vector-icons';
import * as Notifications from 'expo-notifications';
import axios from 'axios';
import * as IntentLauncher from 'expo-intent-launcher';
import * as Battery from 'expo-battery';
import { analyticsService } from '../services/analyticsService';
import { HomeScreenProps } from '../types/navigation';
import { AppHeader } from '../components/common/AppHeader';
import { toastSuccess, toastError } from '../../utils/toast';
import { locationService } from '../services/locationService';
import { sendTrackingStartPing, flushPendingStartPing } from '../services/trackingStartService';
import {
  gpsService, BACKGROUND_SENT_COUNT_KEY, RACE_FINISHED_KEY,
  ensureBackgroundTaskAlive, TRACKING_LOG_KEY, TrackingLogEntry,
  startBackgroundFetchKeepalive, stopBackgroundFetchKeepalive,
  isTracking, getTrackingParams, stopWatching, stopStaleSession, takeStaleClose, attachUi, detachUi, rehydrateTracking,
  LOG_UPLOADED_KEY, getFullTrackingLog,PENDING_FINISH_KEY, FINAL_SENT_COUNT_KEY,
  GPS_HEALTH_KEY, maybeUploadInterimLog, START_BACKGROUNDED_CODE, addLog, getSessionActivity,
  isLogUploadTaken, logClaimValue, clearUploadedTrackingLog, LOG_CLAIM_STALE_MS,
} from '../services/gpsService';
import { isStaleSession, computeRaceStartTime, shouldResumePendingStart, isPreviousDaySession } from '../services/trackingSessionRules';
import { trackingLifecycle, STOP_STUCK_MS } from '../services/trackingLifecycle';
import { startReminderService } from '../services/startReminderService';
import { QUEUE_COUNT_KEY } from '../services/locationQueueService';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { notificationPermissionService, forgetSentPushToken } from '../services/notificationPermissionService';
import { locationQueueService } from '../services/locationQueueService';
import { tokenService } from '../services/tokenService';
import { markSessionEnded } from '../services/sessionExpiry';
import { useAuth } from '../context/AuthContext';
import { API_CONFIG, getApiEndpoint, getDeviceId } from '../constants/config';
import { useNotifications, NotificationData } from '../hooks/useNotifications';
import { followerApi } from '../services/registerFollowerServices';
import { syncFollowDataFromAPI, restoreFollowsWithoutToken, getFollowWriteSeq, adoptIfOtherRow } from '../utils/followStorage';
import { PreRaceCountdown, computeRaceStartMs, startMsFromServer, msUntilStart, formatTimeToStart } from '../components/Home/PreRaceCountdown';
import { ReadinessCard } from '../components/Home/ReadinessCard';
import { ShareTrackingLink } from '../components/Home/ShareTrackingLink';
import { raceReadyService } from '../services/raceReadyService';
import { readPrecise } from '../services/readinessService';
import { locationPopupCopy } from '../utils/locationPopupCopy';
import { watchForOsPrompt } from '../utils/permissionPrompt';
import {
  openLocationSettingsFor,
  PermissionBlockReason,
  requestBatteryOptimizationExemption,
} from '../utils/deviceSettings';

// Styles
import { spacing, typography, commonStyles, palette, fonts } from '../styles/common.styles';
import { homeStyles } from '../styles/home.styles';
import FollowingLiveEventsSection from './FollowingLiveEventsSection';
import { useDimensions } from '../hooks/useDimensions';
import { useLandscapeSidePadding, useSafeAreaEdges, isCompactPopup } from '../hooks/useLandscapeSidePadding';
import ModalScroll from '../components/ui/ModalScroll';
import { FanEmailModal } from '../components/Fanemailmodal';
import { fanEmailStorage } from '../utils/fanEmailStorage';
import { formatClockTime, formatEventDate } from '../utils/timeFormat';
import { ANALYTICS_SCREENS, ANALYTICS_BUTTONS } from '../constants/analyticsScreens';
import { MODAL_ORIENTATIONS } from '../constants/modalOrientations';
import { formatElapsed, formatSessionKm } from '../utils/sessionDisplay';
import { positiveInt } from '../utils/deepLink';

interface StandardApiResponse<T = any> {
  success: boolean;
  data: T;
  error: string | null;
}

export interface FollowingLiveEvent {
  product_app_id: number;
  product_option_value_app_id: number;
  event_name: string;
  event_source: string;
  event_image: string;
  race_date: string;
  race_distance: string;
  race_time: string;
  end_time: string | null;
  timezone: string;
  race_status: 'in_progress' | 'upcoming' | 'finished';
  starts_in_seconds: number;
  starts_in_hours: number;
  starts_in_minutes: number;
  starts_in_secs: number;
  race_start_ts: number;
  server_now_ts: number;
  followed_participants: {
    participant_app_id: number;
    customer_app_id: number;
    bib_number: string;
    firstname: string;
    lastname: string;
    profile_picture: string;
  }[];
}

interface HomeData {
  next_race_participant_app_id?: string;
  next_race_id?: string;
  next_race_name?: string;
  next_race_date?: string;
  next_race_time?: string;
  next_race_interval_for_location?: number | string;
  next_race_category_id?: number;
  show_start_track?: number;
  manual_start?: number;
  server_datetime?: string;
  timezone?: string;
  next_race_in_hours?: number;
  following_live_events?: FollowingLiveEvent[];
  // Growth API: the runner's own bib + distance for the next race, so the app
  // can build their share link. Strings — bibs can be alphanumeric. Absent
  // until the server change ships; the share button hides itself until then.
  next_race_bib_number?: string | null;
  next_race_product_option_value_app_id?: number | string | null;
  /** 'partner' | 'custom' — home_api has always sent it; typed for the race-ready key. */
  event_source?: string;
  /** Next race start as unix seconds (event timezone applied, DST-correct); 0/absent = unknown. */
  next_race_start_ts?: number;
  /** Server clock (unix seconds) when this answer was built. */
  server_now_ts?: number;
}

// ==================== CONSTANTS ====================

// A Start blocked at the permission gate is finished automatically when the
// runner comes back with the problem fixed — but only this soon after (see
// pendingStartAtRef).
export const PENDING_START_MAX_MS = 15 * 60 * 1000;

// A start still "running" after this long is hung (an await that never
// settles — half-open socket, stuck native call): a new Start is let through
// instead of being ignored until the screen remounts (see startingAtRef).
export const START_STUCK_MS = 60 * 1000;

// ✅ How long a Start waits for a running Stop / Stop-log retry before giving
// up with a message (2026-11-26 re-audit). A Stop drains ≤ 30 s and uploads its
// log ≤ 12 s, then ≤ 6 s for the short one; stays below START_STUCK_MS so the waiting start keeps its guard.
export const START_WAIT_FOR_STOP_MS = 55 * 1000;

// screen_ready already logged (race key | local day) — see the effect that logs it.
const screenReadyClaimed = new Set<string>();

// Hard ceiling on the fresh home refetch at Start (2026-10-20 re-check). It ran
// before the engine with only axios's 15 s timeout (which does not reliably fire
// on a half-open socket): on a crowded start line an Android runner who waited
// the 5 s the popup asks for and then locked the phone hit the foreground rule,
// and iOS could outlast its background task. The loaded homeData is the fallback,
// exactly as when the refetch fails.
const START_HOME_REFETCH_MS = 4000;

// Persisted copy of the in-memory start_backgrounded re-arm (pendingStartRef),
// so a process killed in the background still finishes the start on the next
// open — see shouldResumePendingStart.
const PENDING_BG_START_KEY = '@PFSLive:pendingBgStart';

// ✅ Hours threshold — show early tracking warning if race is more than this far away

// Battery-exemption intent and the settings-page ladder moved to
// utils/deviceSettings so the readiness card and the Get race-ready screen
// reuse exactly the same routes as the start-time modal.

// ==================== COMPONENT ====================

const HomeScreen: React.FC<HomeScreenProps> = ({ navigation }) => {
  const { t } = useTranslation(['home', 'common']);

  // Short month names for the next-session card's date, in the app language.
  const monthsShort = useMemo(
    () => t('common:monthsShort', { returnObjects: true }) as string[],
    [t],
  );
  const { width, height } = useDimensions();
  const insets = useSafeAreaInsets();
  const isGestureNav = insets.bottom > 0;
  // width > height: `= width` was always truthy, so portrait 3-button phones
  // also got ['left','right'] (harmless there — no side insets — but wrong) (audit 2026-10-22)
  const isLandscape = width > height;
  // Notched iPhones in landscape resolve to edges ['bottom'] below, so the
  // body sat under the notch — pad it here (audit 2026-10-22).
  const sidePadding = useLandscapeSidePadding();
  // landscape (phone or tablet) or a short window: compact popups (home.styles notif*Compact)
  const popupWindow = useWindowDimensions();
  const compactPopups = isCompactPopup(popupWindow.width, popupWindow.height);
  const safeEdges = useSafeAreaEdges();   // + Android 3-button landscape sides
  const [showFanEmailModal, setShowFanEmailModal] = useState(false);



  // ✅ Notifications hook
  const {
    expoPushToken,
    lastNotification,
    clearLastNotification,
    isRegistering,
    setOnNotificationTap,
  } = useNotifications();

  // ✅ Clearing the token is only half a logout: it leaves the logged-in
  //    screen group mounted and the Firebase user id attached. logout() is what
  //    swaps the navigator and calls clearUserIdentity().
  const { logout } = useAuth();

  // Core states
  const [homeData, setHomeData] = useState<HomeData | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasToken, setHasToken] = useState(false);

  // Tracking states
  const [isGPSActive, setIsGPSActive] = useState(false);
  const [isSendingData, setIsSendingData] = useState(false);
  const [locationUpdateCount, setLocationUpdateCount] = useState(0);
  const [queuedCount, setQueuedCount] = useState(0);
  // ✅ 02_Home-Tracking-Active.png — session clock, odometer and send status.
  // Display only: read from gpsService, never written back into it.
  const [sessionStats, setSessionStats] = useState<{
    startedAt: number | null; distanceKm: number | null; lastSentAt: number | null;
  }>({ startedAt: null, distanceKm: null, lastSentAt: null });
  const [nowTick, setNowTick] = useState(Date.now());

  // "00:42:18" since the session began, and "12 sec ago" since the last accepted
  // position. Both recompute from `nowTick`, which only runs while tracking is on.
  const elapsedLabel = useMemo(
    () => formatElapsed(sessionStats.startedAt, nowTick),
    [sessionStats.startedAt, nowTick],
  );

  const lastSentLabel = useMemo(() => {
    if (!sessionStats.lastSentAt) return t('home:active.justNow');
    const secs = Math.max(0, Math.floor((nowTick - sessionStats.lastSentAt) / 1000));
    if (secs < 5) return t('home:active.justNow');
    if (secs < 60) return t('home:active.secAgo', { n: secs });
    return t('home:active.minAgo', { n: Math.floor(secs / 60) });
  }, [sessionStats.lastSentAt, nowTick, t]);
  const [currentLocation, setCurrentLocation] = useState<{ lat: number; lon: number } | null>(null);
  const [hasPermission, setHasPermission] = useState(false);
  const [raceStartTime, setRaceStartTime] = useState<Date | null>(null);
  const [sendingInterval, setSendingInterval] = useState(30);
  const [timeUntilRace, setTimeUntilRace] = useState<string>('');
  const [serverTimeOffset, setServerTimeOffset] = useState<number>(0);
  const [showPowerSavingModal, setShowPowerSavingModal] = useState(false);
  // Location-permission gate (blocks Start) and the mid-race GPS health banner.
  const [showLocationPermissionModal, setShowLocationPermissionModal] = useState(false);
  const [permissionBlockReason, setPermissionBlockReason] = useState<PermissionBlockReason>('denied');
  // Which situation opened the location popup: the Start flow (a pitch — why
  // to allow) or the mid-race warning banner (a problem report — what broke).
  const [permissionModalMidRace, setPermissionModalMidRace] = useState(false);
  // Mid-race "GPS returns no position" (indoors, tunnel): location is ON and
  // allowed — the permission/location-off copy would be wrong there.
  const [permissionModalNoFix, setPermissionModalNoFix] = useState(false);
  const popupCopy = locationPopupCopy({
    midRace: permissionModalMidRace,
    noFix: permissionModalNoFix,
    reason: permissionBlockReason,
    platform: Platform.OS,
  });
  // Whether the OS will still show its own Location permission page. Decides
  // BOTH what the popup's button can achieve and what its text may promise;
  // false means the button can only reach App info, so the text must say so.
  const [permissionCanAskAgain, setPermissionCanAskAgain] = useState(true);
  const [gpsHealth, setGpsHealth] = useState<string>('');
  const gpsHealthNotifiedRef = useRef(false);

  // ✅ Tracking log — DEBUG only, shows background task events live
  const [trackingLogs, setTrackingLogs] = useState<TrackingLogEntry[]>([]);

  // Start-time battery optimisation check (Android) — answered by
  // handleBatteryStart* below; see startGPSTracking.
  const [showBatteryStartModal, setShowBatteryStartModal] = useState(false);
  const batteryStartResolveRef = useRef<((choice: 'allow' | 'anyway' | 'cancel') => void) | null>(null);

  // ✅ Early tracking warning modal — shown when race is more than 24h away
  const [showEarlyTrackingModal, setShowEarlyTrackingModal] = useState(false);
  // Time to the gun measured when Start was tapped — what that popup says.
  const [earlyMsLeft, setEarlyMsLeft] = useState(0);

  const [showStartConfirmModal, setShowStartConfirmModal] = useState(false);

  // ✅ Stop confirmation — null = closed; 'before'/'after' the gun picks the copy.
  // Was a native Alert.alert, which looked unlike every other popup on this screen.
  const [stopConfirmMode, setStopConfirmMode] = useState<null | 'before' | 'after'>(null);

  // ✅ Two more Home popups, moved off Alert.alert onto the same notif*
  // modal (2026-10-19):
  //   - start failure: the error text, one OK button
  //   - manual override ("start sending now")
  const [startErrorMessage, setStartErrorMessage] = useState<string | null>(null);
  const [showOverrideModal, setShowOverrideModal] = useState(false);

  // ✅ A Stop is running (2026-11-26 audit) — the button reads "Stopping…" and
  // Start is refused until it is done (trackingLifecycle owns the real lock).
  const [isStopping, setIsStopping] = useState(false);
  // ✅ The login was rejected (401): 'tracking' = session kept, log in again to
  // keep sending; 'ended' = logged out, no session running. null = closed.
  const [loginPrompt, setLoginPrompt] = useState<null | 'tracking' | 'ended'>(null);
  // Asked once per rejected token, not on every 5-min poll.
  const loginPromptShownRef = useRef(false);

  // ✅ Notification popup state
  const [notificationPopup, setNotificationPopup] = useState<{
    visible: boolean;
    title: string;
    body: string;
    data: NotificationData | null;
  }>({ visible: false, title: '', body: '', data: null });

  // Refs
  const gpsWatchRef = useRef<{ remove: () => void | Promise<void> } | null>(null);
  const queueProcessorRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const raceStartCheckRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const appState = useRef(AppState.currentState);
  const raceStartTimeRef = useRef<Date | null>(null);
  const isGPSActiveRef = useRef<boolean>(false);
  const serverTimeOffsetRef = useRef<number>(0);
  // ✅ True once serverTimeOffsetRef holds a real offset (home data carried a
  // server_datetime). 0 is a legal offset (event tz = UTC), so the ref alone
  // cannot say "never captured" — and without an offset the gun is unknown.
  const serverTimeOffsetKnownRef = useRef<boolean>(false);
  // ✅ Name of the race the RUNNING session belongs to (from the start, or from
  // the stored session on restore). The tracking card can stay up while home
  // shows something else (M1, 2026-10-18 audit) — it must not label the live
  // session with whatever race home currently offers.
  const [sessionRaceName, setSessionRaceName] = useState<string | undefined>(undefined);
  // ✅ Set when doStartGPSTracking() bails at the permission gate. It means "the
  // runner already tapped START and confirmed — finish the job as soon as the
  // permission requirement is met", so granting Always does not make them tap
  // START and sit through the confirm popup a second time on the start line.
  // Cleared on resume, on explicit dismissal, and once a start clears the gate.
  const pendingStartRef = useRef(false);
  // When it was armed. The return listener only finishes a start armed within
  // PENDING_START_MAX_MS: a runner who granted the permission an hour later
  // (or the next morning) did not ask for tracking to start right then.
  const pendingStartAtRef = useRef(0);
  // ✅ The location popup's "Open settings" already asked the OS once and the
  // answer was no (2026-10-28). The next tap goes straight to Settings: asking
  // again either shows nothing or the same "no", and the popup came back
  // instead of Settings opening — the button looked dead. Cleared by a new
  // Start tap and by the mid-race banner (a new popup, a new decision).
  const osAskedFromPopupRef = useRef(false);
  // "Start anyway" on the precise-location popup: the next start skips that
  // check once (an approximate track beats none — never block the runner).
  const allowApproximateRef = useRef(false);
  // ✅ A start is running (gate → fresh fetch → engine start: seconds on a
  // race-day network). A second tap / "Start anyway" / the return listener
  // used to run a SECOND doStartGPSTracking alongside it — two engine starts.
  // ✅ APP-WIDE (2026-11-26 final check): the lifecycle's shared objects, not a
  // per-screen useRef — Start, header-home remount, Start again on the new
  // screen ran two engine starts at once. Same shape ({ current }), so every
  // guard and the finally below work unchanged.
  const startingRef = trackingLifecycle.startingRef;
  // When that start began: one older than START_STUCK_MS no longer blocks a
  // new Start, and only the newest start clears startingRef in its finally.
  const startingAtRef = trackingLifecycle.startingAtRef;
  const isStarting = () => startingRef.current && Date.now() - startingAtRef.current < START_STUCK_MS;
  // ✅ False once this screen is unmounted (the header's home icon resets the
  // stack → a NEW HomeScreen). A Start still running on the old one must not
  // start timers nobody clears, and must hand its session to the new one.
  const mountedRef = useRef(true);
  // ✅ Ref so GPS callback always reads current value without stale closure
  const isSendingDataRef = useRef<boolean>(false);
  // ✅ Ref to tracking params — needed by watchdog to restart task if killed
  const trackingParamsRef = useRef<{
    intervalSeconds: number;
    notificationTitle: string;
    notificationBody: string;
  } | null>(null);

  // Derived values
  const participantId = homeData?.next_race_participant_app_id || null;
  const eventId = homeData?.next_race_id || null;

  // ==================== NOTIFICATION HELPERS ====================

  const navigateToResultDetails = useCallback((data: NotificationData) => {
    // Whoever knows a push token can send to it: no valid race, no navigation.
    if (positiveInt(String(data.race_id ?? '')) === null) return;
    // Route on where the notification's DATA came from, not on the event type.
    //   tracking_source 'rr'  → RaceResult timing exists → ResultDetails
    //   tracking_source 'gps' → GPS-tracked (custom event, OR partner event with
    //                           race_result_status = 0) → live map
    // Partner events with RR unconfigured send a real product_option_value_app_id
    // but have no results, so the old `pov == 0` test sent them to ResultDetails
    // and it came up empty.
    const eventSource = (data.event_source as string) ?? 'custom';
    const povId = Number(data.product_option_value_app_id ?? 0);

    // Fallback for notifications queued before tracking_source shipped, and for
    // older app installs: pov 0 could only ever mean a custom event.
    const trackingSource =
      (data.tracking_source as string) ?? (povId === 0 ? 'gps' : 'rr');

    if (trackingSource === 'gps') {
      navigation.navigate('LiveTracking', {
        product_app_id: Number(data.race_id),
        product_option_value_app_id: povId,
        event_name: data.event_name,
        event_image: data.event_image,
        sourceScreen: 'FollowerDistanceScreen',
        sectionType: 'follower',
        sourceTab: 'live',
        event_source: eventSource,
      });
    } else {
      navigation.navigate('ResultDetails', {
        product_app_id: Number(data.race_id),
        product_option_value_app_id: povId,
        bib: String(data.bib),
        from_live: 0,
        raceStatus: (data.race_status as any) ?? undefined,
      });
    }
  }, [navigation]);

  const closeNotificationPopup = useCallback(() => {
    setNotificationPopup(p => ({ ...p, visible: false }));
  }, []);

  // ==================== NOTIFICATION HANDLERS ====================

  // ✅ Log push token when ready (DEBUG only)
  // ✅ While tracking is on, refresh the clock every second and the session
  // stats every five. Stops dead when tracking stops — nothing polls at rest.
  useEffect(() => {
    // ✅ Stopped: forget the session (developer report 2026-10-30). Kept, the
    // next Start drew the last race's clock and distance until the first read.
    if (!isGPSActive) {
      setSessionStats({ startedAt: null, distanceKm: null, lastSentAt: null });
      return;
    }

    let cancelled = false;
    let stamped = false;
    const readStats = async () => {
      try {
        const stats = await gpsService.getSessionStats();
        if (cancelled) return;
        stamped = stats.startedAt !== null;
        setSessionStats(stats);
      } catch { /* display only */ }
    };

    setNowTick(Date.now());
    void readStats();
    // Until the engine stamps the new start (a second or three into Start),
    // re-read every tick, so the clock starts at 00:00:01, not at the 5 s poll.
    const tick = setInterval(() => {
      setNowTick(Date.now());
      if (!stamped) void readStats();
    }, 1000);
    const stats = setInterval(() => { void readStats(); }, 5000);
    return () => { cancelled = true; clearInterval(tick); clearInterval(stats); };
  }, [isGPSActive]);

  useEffect(() => {
    if (API_CONFIG.DEBUG && expoPushToken) {
      console.log('📲 Expo push token ready:', expoPushToken);
    }
  }, [expoPushToken]);

  // ✅ Foreground notification — show popup instead of navigating directly
  useEffect(() => {
    if (!lastNotification) return;

    const { title, body, data } = lastNotification.request.content;

    if (API_CONFIG.DEBUG) {
      console.log('📬 Foreground notification received:', { title, body, data });
    }

    if (data?.race_id && data?.event_name) {
      setNotificationPopup({
        visible: true,
        title: title ?? '',
        body: body ?? '',
        data: data as NotificationData,
      });
    }

    clearLastNotification();
  }, [lastNotification, clearLastNotification]);

  // ✅ Background/killed tap — register handler so hook can navigate immediately
  useEffect(() => {
    setOnNotificationTap((data: NotificationData) => {
      // ✅ The same push may already sit in the in-app popup (it arrived in the
      // foreground, then the runner tapped the OS banner): close it, or "View"
      // under it opened the screen a second time (2026-11-26 re-audit).
      closeNotificationPopup();
      navigateToResultDetails(data);
    });

    return () => setOnNotificationTap(null);
  }, [navigateToResultDetails, setOnNotificationTap, closeNotificationPopup]);

  // ✅ Show notification registration status (DEBUG only)
  useEffect(() => {
    if (API_CONFIG.DEBUG && isRegistering) {
      console.log('🔄 Registering device for push notifications...');
    }
  }, [isRegistering]);

  useEffect(() => {
    // Wait for the silent token registration to settle, so a user who HAS
    // notifications doesn't run the token-less path first.
    if (isRegistering) return;

    const syncFromServer = async () => {
      try {
        if (expoPushToken) {
          const seq = getFollowWriteSeq();
          try {
            const data = await followerApi.getFollowerData(expoPushToken);
            // The token's row is not the one the phone holds an id for: merge.
            if (await adoptIfOtherRow(data as any)) return;
            await syncFollowDataFromAPI(
              data.followed_customers ?? [],
              data.followed_bibs ?? {},
              seq,
              data.follow_seq,
            );
            return;
          } catch (e: any) {
            // Token not known server-side (registration failed / reinstall):
            // fall back to the device_id restore below — and make the phone
            // send its token again (it still believes the server has it).
            if (e?.code === 'follower_not_found') {
              try { await AsyncStorage.removeItem('expo_push_token'); } catch { /* silent */ }
              forgetSentPushToken();
              void notificationPermissionService.registerIfGranted();
            }
          }
        }

        // No push token (notifications off or not yet asked). Restore used to
        // be skipped entirely here, so a reinstall without notifications lost
        // every follow. Keyed on device_id instead — see followStorage.
        await restoreFollowsWithoutToken();
      } catch {
        // Silent — local data stays as fallback if server unreachable
      }
    };

    syncFromServer();
  }, [expoPushToken, isRegistering]);

  // ✅ Pre-start countdown — same maths as doStartGPSTracking, anchored to when
  // this homeData arrived. Display only; Start recomputes from a fresh fetch.
  const raceStartMs = useMemo(
    () =>
      // Placeholder start (00:00 / 00:01 — the real gun time isn't known):
      // no countdown; it would count down to midnight.
      /^00:0[01](:00)?$/.test(String(homeData?.next_race_time ?? '').trim()) ? null :
      // The server's start instant (event timezone, DST-correct) when it
      // sends one; the wall-clock maths is off by an hour across a DST change.
      startMsFromServer(homeData?.next_race_start_ts, homeData?.server_now_ts, Date.now()) ??
      computeRaceStartMs(
        homeData?.next_race_date,
        homeData?.next_race_time,
        homeData?.server_datetime,
        Date.now(),
      ),
    [homeData],
  );

  // ✅ Get race-ready fallback + activation funnel, once per race.
  //  - Opens the flow for runners who connected before it existed, or whose
  //    email link never opened the app. Only while the race is still > 3h
  //    away: on race morning the readiness card and the Start gate handle it —
  //    the point is never to ask at the start line.
  //  - start_step 'screen_ready': Start was visible for this race (once a day)
  //    — the denominator that separates "never pressed" from "pressed and blocked".
  // Boolean, not the hours value: next_race_in_hours changes every ~36 s
  // (2-decimal rounding), which would re-run this effect on every refetch.
  const raceMoreThan3hAway = (homeData?.next_race_in_hours ?? 0) > 3;
  // Any of Home's own popups up → don't push Get race-ready (it would open
  // UNDER the modal). In the deps, so it opens once the popup closes.
  const homeModalOpen =
    showStartConfirmModal || showEarlyTrackingModal ||
    showLocationPermissionModal || showPowerSavingModal || notificationPopup.visible ||
    showFanEmailModal || stopConfirmMode !== null || startErrorMessage !== null ||
    showOverrideModal || showBatteryStartModal || loginPrompt !== null;
  // Read at the last moment by maybeOpen (its checks are async — a popup can
  // open, or Start be pressed, while they run).
  // Focus is a dep of the race-ready trigger: when Home wasn't on screen as
  // its data arrived (cold start from a push tap), returning to Home retries.
  const homeIsFocused = useIsFocused();
  const homeModalOpenRef = useRef(homeModalOpen);
  homeModalOpenRef.current = homeModalOpen;
  // Same key as CreatePersonalEvent for custom events (their ids come from
  // another table and can collide with partner ids). Also the race_id of every
  // start_step event: a custom event's id logged bare joined it with the
  // partner race that happens to share the number.
  const raceReadyKey = eventId ? (homeData?.event_source === 'custom' ? `custom_${eventId}` : String(eventId)) : null;
  useEffect(() => {
    if (homeData?.show_start_track !== 1 || !eventId || isGPSActive) return;

    void (async () => {
      try {
        // The runner's LOCAL day — the UTC date flipped mid-evening (or
        // mid-morning east of UTC) and logged the same day twice.
        const d = new Date();
        const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        // ONE map key ({ raceId: day }), pruned to today's entries — a key per
        // race piled up in storage for good.
        const KEY = '@PFSLive:startReadyLogged';
        // Claimed in memory BEFORE the storage read: this effect re-runs on
        // every dep change, and two runs both read "not logged yet" before
        // either write landed — screen_ready logged twice.
        const claim = `${raceReadyKey}|${day}`;
        if (screenReadyClaimed.has(claim)) return;
        screenReadyClaimed.add(claim);
        let map: Record<string, string> = {};
        try {
          const parsed = JSON.parse((await AsyncStorage.getItem(KEY)) || '{}');
          if (parsed && typeof parsed === 'object') map = parsed;
        } catch { /* corrupt → start over */ }
        if (map[String(raceReadyKey)] !== day) {
          const next: Record<string, string> = {};
          for (const [k, v] of Object.entries(map)) if (v === day) next[k] = v;
          next[String(raceReadyKey)] = day;
          await AsyncStorage.setItem(KEY, JSON.stringify(next));
          void analyticsService.logStartStep('screen_ready', undefined, raceReadyKey);
          // The old one-key-per-race entries — dropped once.
          const legacy = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith(KEY + ':'));
          if (legacy.length) await AsyncStorage.multiRemove(legacy);
        }
      } catch { /* analytics only */ }
    })();

    if (raceMoreThan3hAway && !homeModalOpen && homeIsFocused) {
      void raceReadyService.maybeOpen({
        raceKey: raceReadyKey,
        raceName: homeData?.next_race_name,
        source: 'home',
        onlyFromRoute: 'HomeScreen',
        stillAllowed: () => !homeModalOpenRef.current && navigation.isFocused(),
      });
    }
  }, [homeData?.show_start_track, eventId, isGPSActive, raceMoreThan3hAway, homeModalOpen, homeIsFocused, raceReadyKey, homeData?.next_race_name, navigation]);

  // ==================== UTILITIES ====================

  const getServerTime = useCallback((): Date => {
    const deviceTime = new Date();
    return new Date(deviceTime.getTime() + serverTimeOffsetRef.current);
  }, []);

  const hasRaceStarted = useCallback((): boolean => {
    if (homeData?.manual_start === 1) return true;
    if (!raceStartTimeRef.current) return false;
    // ✅ raceStartTimeRef is real UTC ms (computeRaceStartTime / stored session gun).
    // Compare against Date.now() directly — no offset needed.
    // getServerTime() returns fake-UTC ms (event-tz number) which is
    // numerically larger than real UTC, causing race to appear started early.
    return Date.now() >= raceStartTimeRef.current.getTime();
  }, [homeData?.manual_start]);

  const checkPowerSavingMode = useCallback(async (): Promise<boolean> => {
    if (Platform.OS !== 'android') {
      try {
        return await Battery.isLowPowerModeEnabledAsync();
      } catch {
        return false;
      }
    }

    try {
      // getPowerStateAsync is more reliable than isLowPowerModeEnabledAsync
      // on MIUI — it reads the full power state object
      const powerState = await Battery.getPowerStateAsync();
      console.log('🔋 Full power state:', powerState);
      return powerState.lowPowerMode === true;
    } catch {
      return false;
    }
  }, []);

  const openPowerSavingSettings = useCallback(async () => {
    if (Platform.OS !== 'android') return;
    try {
      await IntentLauncher.startActivityAsync('android.settings.BATTERY_SAVER_SETTINGS');
    } catch {
      try {
        await IntentLauncher.startActivityAsync('android.settings.BATTERY_SAVER_SETTINGS');
      } catch { /* silent */ }
    }
  }, []);

  // ==================== DATA FETCHING ====================

  const checkPermissions = useCallback(async () => {
    const hasPerms = await gpsService.hasPermissions();
    setHasPermission(hasPerms);
  }, []);

  const loadQueueSize = useCallback(async () => {
    const size = await locationQueueService.getQueueSize();
    setQueuedCount(size);
  }, []);

  const initializeScreen = useCallback(async () => {
    try {
      setLoading(true);

      const token = await tokenService.getToken();
      setHasToken(!!token);

      // ✅ Always fetch home data — a logged-out fan still needs
      //    following_live_events (keyed on device_id). The token-only work
      //    (GPS permissions + queue size, which are participant-tracking
      //    concerns) stays gated behind a present token.
      if (token) {
        await Promise.all([
          fetchHomeData(),
          checkPermissions(),
          loadQueueSize(),
        ]);
      } else {
        if (API_CONFIG.DEBUG) console.log('⚠️ No token - fetching follower data only');
        await fetchHomeData();
      }
    } catch (error) {
      if (API_CONFIG.DEBUG) console.error('❌ Error initializing screen:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  // ✅ A rejected login (401 / action 'unauthorized') used to be handled
  // SILENTLY — token removed, logout() swapped the navigator, home emptied — also
  // in the middle of a race (2026-11-26 audit). The engine kept recording, every
  // send failed 401 and queued, and the runner saw nothing but a growing queue
  // (the 20-min "not sending" warning then blamed mobile data).
  //  - session live → token AND session kept (fixes keep queuing; 'unauthorized'
  //    is never a permanent reject, so none is dropped) and the runner is asked
  //    to log in again; the queue drains under the new token.
  //  - no session → logged out as before, but told so instead of silently.
  // No token sent at all → nothing to tell (a fan), the old silent path.
  const handleUnauthorized = useCallback(async (hadToken: boolean, token: string | null = null) => {
    // ✅ A Start in progress counts as live (2026-11-26 re-audit): a 401 on the
    // Start's own fresh home fetch logged the runner out while the start went on
    // with old home data and no token. Kept + asked to log in, like mid-race.
    let live = isGPSActiveRef.current || isStarting();
    if (!live) {
      try { live = await isTracking(); } catch { /* unreadable → not live */ }
    }
    if (live && hadToken) {
      if (!loginPromptShownRef.current) {
        loginPromptShownRef.current = true;
        setLoginPrompt('tracking');
      }
      return;
    }
    // ✅ This session is ended HERE, with its own popup: a late 401 of the same
    // token (e.g. the readiness report) must not reset the stack over it.
    markSessionEnded(token);
    await tokenService.removeToken();
    logout();
    setHasToken(false);
    setHomeData(null);
    // Logged out → no "start tracking" reminder for a race this phone no longer shows.
    void startReminderService.cancel();
    if (hadToken && !loginPromptShownRef.current) {
      loginPromptShownRef.current = true;
      setLoginPrompt('ended');
    }
  }, [logout]);

  const fetchHomeData = useCallback(async (fresh: boolean = false): Promise<HomeData | null> => {
    let token: string | null = null;
    try {
      token = await tokenService.getToken();
      const deviceId = await getDeviceId();

      // ✅ Do NOT bail out when there is no token. A not-logged-in fan still
      //    needs home data (following_live_events) to see who they follow —
      //    that section is keyed on device_id, which getDeviceId() provides
      //    regardless of login. We only set hasToken so the participant-only
      //    UI (start-tracking card) stays hidden for logged-out users; the
      //    fetch itself proceeds either way. When a token IS present we send
      //    the auth headers; when it isn't we send a plain device_id body so
      //    the server returns the follower payload only.
      setHasToken(!!token);

      const headers = token
        ? await API_CONFIG.getHeaders()
        : { 'Content-Type': 'application/json' };
      const requestBody: { device_id: string; fresh?: number } = {
        device_id: deviceId,
      };
      // ✅ When pressing Start, request a cache-bypassed read so a just-edited
      // race start time is reflected (the home response is cached ~45s server-side).
      if (fresh) requestBody.fresh = 1;

      if (API_CONFIG.DEBUG) console.log('📤 Fetching home data');

      if (API_CONFIG.DEBUG) console.log(requestBody);

      const response = await axios.post<StandardApiResponse>(
        getApiEndpoint(API_CONFIG.ENDPOINTS.HOME),
        requestBody,
        { headers, timeout: API_CONFIG.TIMEOUT },
      );

      if (API_CONFIG.DEBUG) {
        console.log('📡 Home API response:', response.data);
      }

      // ✅ Check for unauthorized action
      if (response.data.success && response.data.data?.action === 'unauthorized') {
        if (API_CONFIG.DEBUG) {
          console.log('🔐 Token invalid/expired - clearing session silently');
        }

        await handleUnauthorized(!!token, token);
        setLoading(false);
        return null;
      }

      // ✅ Normal success flow
      if (response.data.success && response.data.data) {
        // A token that works again (logged in anew) may be asked about again.
        if (token) loginPromptShownRef.current = false;
        setHomeData(response.data.data);


        // ✅ Calculate server time offset.
        // server_datetime is in event timezone (e.g. Brussels), NOT UTC.
        // Parse as fake-UTC (append 'Z') so JS doesn't apply device timezone.
        // offset = serverFakeMs - Date.now()
        //   → how far ahead event-tz time is from real UTC (in ms)
        // getServerTime() = Date.now() + offset = current time in event tz (as UTC ms)
        // This lets hasRaceStarted() compare raceTime (UTC ms) against event-tz now correctly.
        if (response.data.data.server_datetime) {
          try {
            const serverFakeMs = new Date(
              response.data.data.server_datetime.replace(' ', 'T') + 'Z'
            ).getTime();
            const offset = serverFakeMs - Date.now();

            if (!isNaN(offset)) {
              setServerTimeOffset(offset);
              serverTimeOffsetRef.current = offset;
              serverTimeOffsetKnownRef.current = true;
            }

            if (API_CONFIG.DEBUG) {
              console.log('🖥️ server_datetime (event tz):', response.data.data.server_datetime);
              console.log('⏱️ event tz offset from UTC:', (offset / 3600000).toFixed(2), 'h');
              console.log('🕐 getServerTime() now:', new Date(Date.now() + offset).toISOString());
            }
          } catch (error) {
            if (API_CONFIG.DEBUG) console.error('Error calculating offset:', error);
          }
        }

        // ✅ Return the fresh data so callers (doStartGPSTracking) can use it
        // synchronously without waiting for the state update to land.
        return response.data.data as HomeData;
      }
    } catch (error: any) {
      if (API_CONFIG.DEBUG) {
        console.error('❌ Error fetching home data:', error.message);
      }

      // ✅ Handle 401 status
      if (error?.response?.status === 401) {
        if (API_CONFIG.DEBUG) {
          console.log('🚨 401 Unauthorized - clearing session silently');
        }

        await handleUnauthorized(!!token, token);
        return null;
      }

      // ✅ Handle other errors silently
      if (API_CONFIG.DEBUG) {
        console.log('⚠️ Network error - keeping current state');
      }
    } finally {
      setLoading(false);
    }
    return null;
  }, [handleUnauthorized]);

  // ==================== GPS TRACKING ====================

  const calculateTimeUntilRace = useCallback(() => {
    if (homeData?.manual_start === 1) {
      setTimeUntilRace(t('home:status.manualStartReady'));
      return;
    }

    if (!raceStartTimeRef.current) {
      setTimeUntilRace('');
      return;
    }

    try {
      // ✅ raceStartTimeRef is real UTC ms — compare against Date.now() directly.
      const now = Date.now();
      const raceTime = raceStartTimeRef.current;
      const diff = raceTime.getTime() - now;

      if (diff <= 0) {
        setTimeUntilRace('Race started!');
        return;
      }

      const hours = Math.floor(diff / (1000 * 60 * 60));
      const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      const seconds = Math.floor((diff % (1000 * 60)) / 1000);

      setTimeUntilRace(`${hours}h ${minutes}m ${seconds}s`);
    } catch (error) {
      if (API_CONFIG.DEBUG) console.error('Error calculating time:', error);
      setTimeUntilRace('');
    }
  }, [homeData?.manual_start, getServerTime, t]);

  const startQueueProcessor = useCallback(() => {
    // ✅ No home-id guard any more (M8, 2026-10-18 audit). The restore effect
    // calls this on mount, usually BEFORE home data has loaded — the old
    // `!participantId` early return meant the foreground drain never started for
    // a restored session and nothing retried it. The ids are now resolved per
    // tick, from the running session first (see below).
    if (queueProcessorRef.current) return;

    queueProcessorRef.current = setInterval(async () => {
      // Foreground twin of the heartbeat's interim-log check: a session that is
      // past the gun and has sent nothing ships its device log (one-shot).
      void maybeUploadInterimLog();
      // A start ping the in-line retries could not deliver (no-op otherwise).
      void flushPendingStartPing();

      // ✅ Check queue count key first — cheap single string read,
      // avoids parsing full queue JSON when nothing is queued.
      const queueSize = await locationQueueService.getQueueSize();
      if (queueSize === 0) return;

      try {
        // ✅ The RUNNING session's ids, not home's: home can show another race
        // mid-session (M2). Home ids are only the fallback when nothing is stored.
        const sp = await getTrackingParams();
        const qPid = sp?.participantId ?? participantId;
        const qEid = sp?.eventId ?? eventId;
        if (!qPid || !qEid) return;
        const sentCount = await locationService.processQueue(String(qPid), String(qEid));
        if (sentCount > 0) {
          if (API_CONFIG.DEBUG) {
            toastSuccess(
              t('home:tracking.queueProcessed'),
              t('home:tracking.queuedSent', { count: sentCount })
            );
          }
        }
      } catch (error) {
        // Silent fail
      }
    }, 10000);  // ✅ 10s — quick retry when network recovers after instability.
    // Safe: getQueueSize() exits immediately if queue is empty.
  }, [participantId, eventId, loadQueueSize, t]);

  const startRaceStartChecker = useCallback(() => {
    if (raceStartCheckRef.current) return;

    raceStartCheckRef.current = setInterval(() => {
      // ✅ Use ref — not state — so callback reads current value not stale closure
      const started = hasRaceStarted();
      if (API_CONFIG.DEBUG) {
        console.log('🕐 Race check — started:', started, '| now (UTC):', new Date().toISOString(), '| raceTime (UTC):', raceStartTimeRef.current?.toISOString());
      }
      if (started && !isSendingDataRef.current) {
        isSendingDataRef.current = true;
        setIsSendingData(true);

        if (API_CONFIG.DEBUG) {
          toastSuccess(t('home:tracking.raceStarted'), t('home:tracking.nowSending'));
        }

        // ✅ Race has started — stop the checker, no longer needed
        if (raceStartCheckRef.current) {
          clearInterval(raceStartCheckRef.current);
          raceStartCheckRef.current = null;
        }
      }
    }, 30000);
  }, [hasRaceStarted, getServerTime, t]);

  /**
   * Core GPS tracking logic — called after all confirmations passed.
   */
  // ✅ Never start beside a Stop or the Stop-log retry (trackingLifecycle,
  // 2026-11-26): an old Stop still draining wrote into the new session. WAITED
  // for, not refused — a resumed start (back from Settings, the pocketed-Android
  // resume on a cold start) used to be dropped silently while the lock was held.
  // Only a lock still held after the wait gives up, and says so. Called BEFORE
  // the start guard is taken (second audit): taken first, its 60 s clock ran
  // during the ≤ 50 s wait and the guard could expire mid-start.
  const waitForStopLock = async (): Promise<boolean> => {
    if (await trackingLifecycle.waitUntilFree(START_WAIT_FOR_STOP_MS)) return true;
    toastError(t('home:tracking.stopInProgressTitle'), t('home:tracking.stopInProgressBody'));
    return false;
  };

  // Set below, where stopGPSTracking exists (Start needs it for [#ALREADY-FINISHED]).
  const endFinishedStartRef = useRef<(opts?: { raceAlreadyFinished?: boolean; quiet?: boolean }) => Promise<boolean>>(async () => false);

  const doStartGPSTracking = useCallback(async () => {
    // iOS background time for the start — taken after the last popup (see
    // gpsService.beginStartWindow), always released in finally.
    let startWindow: number | null = null;
    if (!(await waitForStopLock())) return;
    // One start at a time, and never over a running session (see startingRef).
    if (isStarting() || isGPSActiveRef.current) return;
    startingRef.current = true;
    const startedAt = Date.now();
    startingAtRef.current = startedAt;
    // "Start anyway" covers THIS start only — consumed here whatever happens
    // next, so a start that bails earlier in the gate (location off, no
    // Always) cannot carry it over to a later, unrelated start.
    const allowApproximate = allowApproximateRef.current;
    allowApproximateRef.current = false;
    try {
      // Any Stop from here on — from THIS screen or a new one after a remount —
      // must take the engine down once it is up (see the check after it).
      const stopEpochAtStart = trackingLifecycle.stopEpoch();
      // ── BATTERY SAVER GATE — on EVERY start path (2026-10-20) ────────────
      // startGPSTracking (the button) already refuses Battery Saver / Low Power
      // Mode, but the resumed starts call this function directly: back from the
      // permission screen, back after a pocketed Android start, the cold-start
      // resume. Battery Saver switched on in between went straight through.
      if (await checkPowerSavingMode()) {
        // growth_v0.1: every gate that stops a start is a funnel step
        void analyticsService.logStartStep('blocked', 'power_saving', raceReadyKey);
        setShowPowerSavingModal(true);
        return;
      }

      // ── PERMISSION GATE ─────────────────────────────────────────────────
      // This used to accept FOREGROUND permission alone and start tracking.
      // That is what broke the 2026-08-23 race: a runner with "While Using the
      // App" passed the check, saw a green GPS-Active banner, and recorded
      // nothing once the phone went in a pocket — seven sessions, one of them
      // for nine hours, none of which ever recovered.
      //
      // Background ("Always") is not optional for a race tracker, so we block
      // and tell the runner instead of starting a session that cannot work.
      //
      // CHECK ONLY — do not request here. On Android 11+ the background request
      // is what makes the OS open Livio's Location permission page, and the OS
      // grants that routing roughly once: request again straight after and it
      // returns silently having shown nothing. Requesting here therefore burned
      // the one useful ask BEFORE the popup appeared, leaving the popup's
      // button with nothing left to trigger — it looked completely dead. The
      // ask now belongs to that button, which is the whole point of it.
      const perms = await gpsService.getPermissionState();
      setHasPermission(perms.foreground);
      setPermissionCanAskAgain(perms.canAskAgain);

      // Phone-wide Location switch FIRST: while it is off, iOS reports the
      // app's permission as "denied", so the popup blamed the app permission
      // and sent the runner to Livio's settings page, which can't fix it.
      // Same order as the readiness card (readinessService.getState).
      if (!(await gpsService.isLocationServiceEnabled())) {
        setPermissionBlockReason('location_off');
        setPermissionModalMidRace(false);
        setPermissionModalNoFix(false);
        void analyticsService.logStartStep('blocked', 'location_off', raceReadyKey);
        pendingStartRef.current = true;
        pendingStartAtRef.current = Date.now();
        setShowLocationPermissionModal(true);
        return;
      }

      if (!perms.foreground || !perms.background) {
        setPermissionBlockReason(perms.foreground ? 'no_background_perm' : 'denied');
        setPermissionModalMidRace(false);
        setPermissionModalNoFix(false);
        // Funnel only (Firebase) — never a server tracking row. See logStartStep.
        void analyticsService.logStartStep(
          'blocked',
          `${perms.foreground ? 'no_background' : 'denied'}_${perms.canAskAgain ? 'can_ask' : 'settings'}`,
          raceReadyKey,
        );
        // Arm the resume — see pendingStartRef. Without this the runner grants
        // Always and comes back to a stopped tracker.
        pendingStartRef.current = true;
        pendingStartAtRef.current = Date.now();
        setShowLocationPermissionModal(true);
        return;
      }

      // Precise location off ("Approximate" on Android 12+, "Precise: Off" on
      // iOS 14+): everything above passes, the session starts and shows green,
      // and the live track is off by kilometres. Checked AFTER the location
      // switch and the permission (same order as the readiness card). Advice,
      // not a wall: the popup's "Start anyway" continues the start.
      if (!allowApproximate && (await readPrecise()) === false) {
        setPermissionBlockReason('precise');
        setPermissionModalMidRace(false);
        setPermissionModalNoFix(false);
        void analyticsService.logStartStep('blocked', 'approximate', raceReadyKey);
        // Armed: coming back from Settings finishes the start (re-checked here).
        pendingStartRef.current = true;
        pendingStartAtRef.current = Date.now();
        setShowLocationPermissionModal(true);
        return;
      }

      // (The master Location switch is checked first, above — permissions can
      // ALL be granted while it is off; the session used to start, show
      // "GPS Active", and record nothing — the 23 Aug failure.)

      // Past the gate — disarm, so a later unrelated foreground cannot fire a
      // phantom start.
      pendingStartRef.current = false;

      // (Approximate location: handled by the precise gate above — readPrecise +
      // "Start anyway" — so master's separate M6 alert is not repeated here.)

      // ✅ Re-fetch home data FRESH (cache-bypassed) at the moment Start is
      // pressed. The organiser can edit the race start_hour right before the
      // gun; the home response is cached ~45s server-side, and the session
      // captures the race start time ONCE below — so a stale value makes the
      // race-start gate hold every fix as "not started yet" against the wrong
      // time (the missed-start incident). Use the RETURNED value directly:
      // reading the homeData state right after the await won't reflect the
      // update yet. Fall back to existing state if the fresh fetch fails, so an
      // offline start still works.
      // From here on nothing waits for the runner, so a phone pocketed now must
      // not be suspended before the engine starts (iOS only; null on Android).
      startWindow = await gpsService.beginStartWindow();
      const fresh = await Promise.race([
        fetchHomeData(true),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), START_HOME_REFETCH_MS)),
      ]);
      const raceData = fresh ?? homeData;

      // ✅ Home answered but offers NO race (M7, 2026-10-18 audit): the race was
      // removed / the registration cancelled since the screen loaded. Starting
      // anyway fell through to the stale state ids or sent participant '0'.
      // Abort with the same message the Start button uses for missing ids. An
      // offline start (fresh === null) still falls back to the loaded state.
      if (fresh && (!fresh.next_race_participant_app_id || !fresh.next_race_id)) {
        toastError(t('home:errors.missingInfo'), t('home:errors.missingInfoDescription'));
        return;
      }

      // Parse race start time
      if (raceData?.next_race_date && raceData?.next_race_time) {
        try {
          // ✅ race_date/race_time are event-local. The gun is converted with the
          // event-tz offset captured WHEN home data arrived (serverTimeOffsetRef,
          // set in fetchHomeData) — see computeRaceStartTime (H2, 2026-10-18).
          // The old `Date.now() + (race − server_datetime)` re-read the stored
          // server_datetime: when the fresh fetch above failed and we fell back to
          // hours-old home data, the gun landed late by exactly that age and
          // every fix after the real gun was held as "race not started".
          //
          // No offset ever captured (no server_datetime) → gun unknown, as before.
          const raceTime = serverTimeOffsetKnownRef.current
            ? computeRaceStartTime(raceData.next_race_date, raceData.next_race_time, serverTimeOffsetRef.current)
            : null;

          if (raceTime) {
            if (!isNaN(raceTime.getTime())) {
              setRaceStartTime(raceTime);
              raceStartTimeRef.current = raceTime;

              if (API_CONFIG.DEBUG) {
                console.log('✅ race_time (event tz):', `${raceData.next_race_date} ${raceData.next_race_time}`);
                console.log('✅ event tz offset:', (serverTimeOffsetRef.current / 3600000).toFixed(2), 'h');
                console.log('✅ raceTime (UTC):', raceTime.toISOString());
              }
            }
          } else {
            // No server_datetime — cannot reliably compute race time
            // Clear it so the background task does not send prematurely
            setRaceStartTime(null);
            raceStartTimeRef.current = null;
            if (API_CONFIG.DEBUG) console.warn('⚠️ No server_datetime — race time not set');
          }
        } catch (error) {
          if (API_CONFIG.DEBUG) console.error('❌ Error parsing race time:', error);
        }
      } else {
        setRaceStartTime(null);
        raceStartTimeRef.current = null;
      }

      // Get sending interval
      let intervalValue = 30;
      if (raceData?.next_race_interval_for_location) {
        const rawInterval = raceData.next_race_interval_for_location;
        const parsed = typeof rawInterval === 'number' ? rawInterval : parseInt(String(rawInterval));
        if (!isNaN(parsed) && parsed > 0) intervalValue = parsed;
      }
      setSendingInterval(intervalValue);

      // An old session closed before this Start (cold boot): not this one's business.
      takeStaleClose();
      setIsGPSActive(true);
      isGPSActiveRef.current = true;

      // ✅ No separate "first fix" request before the engine starts (M5, 2026-10-18).
      // It used expo-location's getCurrentPositionAsync, which can hang for a long
      // time indoors / in a crowded start pen (and a throw aborted the whole start).
      // Capping it with a timeout would leave that request running WHILE Transistor
      // starts — two concurrent CLLocationManager users, exactly what "Option B"
      // (gpsService header) removed because it destabilised Hermes. The engine's
      // first onLocation fills the screen via attachUi/the UI callback instead.

      const raceAlreadyStarted = hasRaceStarted();
      if (raceAlreadyStarted) {
        isSendingDataRef.current = true;
        setIsSendingData(true);
      }

      // ✅ participant/event ids — prefer the fresh fetch (an edit could in
      // principle change them) but fall back to the derived state values.
      const startParticipantId = raceData?.next_race_participant_app_id ?? participantId;
      const startEventId = raceData?.next_race_id ?? eventId;

      // A Stop suspended earlier (iOS) that resumes now must not write into this session.
      trackingLifecycle.noteEngineStart();
      const gpsWatch = await gpsService.startWatchingPosition(
        async (gpsPosition) => {
          if (!isGPSActiveRef.current) {
            if (API_CONFIG.DEBUG) console.log('GPS inactive - skipping send');
            return;
          }

          setCurrentLocation({
            lat: gpsPosition.latitude,
            lon: gpsPosition.longitude,
          });

          // ✅ Background task handles the actual API send.
          // Foreground callback only updates UI state (position dot, sending indicator).
          const shouldSend = hasRaceStarted();

          if (shouldSend && !isSendingDataRef.current) {
            isSendingDataRef.current = true;
            setIsSendingData(true);
            if (API_CONFIG.DEBUG) {
              toastSuccess(t('home:tracking.raceStarted'), t('home:tracking.nowSending'));
            }
          }
        },
        () => {
          toastError(t('home:errors.gpsError'), t('home:errors.gpsErrorDescription'));
        },
        intervalValue,
        String(startParticipantId)!,  // ✅ passed to background task via AsyncStorage
        String(startEventId)!,        // ✅ passed to background task via AsyncStorage
        t('home:tracking.backgroundNotificationTitle'),       // ✅ from language file
        t('home:tracking.backgroundNotificationBody'),        // ✅ from language file
        raceData?.next_race_category_id,                      // ✅ movement threshold per sport
        raceStartTimeRef.current?.toISOString() ?? null,      // ✅ background task race check
        raceData?.manual_start,                               // ✅ skip race check if manual
        raceData?.next_race_name,                             // ✅ analytics only — lets the
                                                              //    BACKGROUND finish send race_name
      );

      // ✅ Stopped WHILE the engine was starting (2026-11-26 audit). isGPSActive
      // goes true before startWatchingPosition (the card shows at once), so Stop
      // could be pressed in that window: it found no handle, tore nothing down,
      // and the engine then came up anyway — sending, safety notifications armed,
      // timers started — under a screen showing Start. The runner's Stop wins:
      // take the fresh engine straight down and do nothing else.
      // A Stop on ANOTHER (remounted) screen counts too — it bumped the shared
      // stop epoch; this screen's own ref never saw it (re-audit: orphan engine).
      if ((mountedRef.current && !isGPSActiveRef.current) || trackingLifecycle.stopEpoch() !== stopEpochAtStart) {
        try { await gpsWatch.remove(); } catch { /* silent */ }
        return;
      }

      gpsWatchRef.current = gpsWatch;
      setSessionRaceName(raceData?.next_race_name);

      // ✅ START PING — fire-and-forget, retried, persisted, carries diagnostics.
      // See trackingStartService for the rules and the incidents behind them.
      // Sent only AFTER the engine started (2026-10-19, event 19 review): it used
      // to go out first, so a start that then threw still left a server start row
      // — p4537/p4807/p4826 looked "tracking" to the server with no session on
      // the phone at all.
      const pingEpoch = `${trackingLifecycle.startEpoch()}/${trackingLifecycle.stopEpoch()}`;
      void sendTrackingStartPing({
        participantId: startParticipantId,
        eventId: startEventId,
        startedAfterGun: raceAlreadyStarted,
        isStillTracking: () => isGPSActiveRef.current,
      }).then(async (result) => {
        // ✅ [#ALREADY-FINISHED] RaceResult has this runner's finish: end the
        // session just started, with the reason instead of the usual Stop toast.
        // A Stop that is refused leaves it to the 1 s finish tick, and so does a
        // screen that is gone. Never once this session was stopped or another one
        // started: the flag would then end the NEXT Start.
        if (result !== 'finished' || !isGPSActiveRef.current
            || `${trackingLifecycle.startEpoch()}/${trackingLifecycle.stopEpoch()}` !== pingEpoch) return;
        await addLog('🏁', 'RaceResult already has the finish: session closed right after Start');
        if (mountedRef.current && await endFinishedStartRef.current({ raceAlreadyFinished: true, quiet: true })) {
          toastSuccess(t('home:tracking.alreadyFinishedTitle'), t('home:tracking.alreadyFinishedBody'));
        } else if (trackingLifecycle.holder() !== 'stop') {
          await AsyncStorage.setItem(RACE_FINISHED_KEY, '1');
        }
      }).catch(() => { /* silent — the first accepted position ends it, as before */ });

      // ✅ Start background fetch keepalive — fires every 15s via JobScheduler.
      // Bypasses Samsung One UI Adaptive Battery throttling of GPS during walking.
      await startBackgroundFetchKeepalive();

      // ✅ Store for watchdog use in AppState listener
      trackingParamsRef.current = {
        intervalSeconds: intervalValue,
        notificationTitle: t('home:tracking.backgroundNotificationTitle'),
        notificationBody: t('home:tracking.backgroundNotificationBody'),
      };

      // ✅ This screen was unmounted while the engine started (header home icon =
      // stack reset → a new HomeScreen, 2026-11-26 audit). Timers started here
      // would never be cleared (the unmount cleanup already ran), and the new
      // screen restored nothing (no session existed when it mounted) — it showed
      // Start over a running engine. Hand the session to the mounted screen.
      if (!mountedRef.current) {
        trackingLifecycle.notifySessionStarted();
      } else {
        startQueueProcessor();

        if (raceData?.manual_start !== 1) {
          startRaceStartChecker();
        }
      }

      let message = '';
      if (raceData?.manual_start === 1) {
        message = t('home:tracking.manualStartEnabled');
      } else if (raceAlreadyStarted) {
        message = t('home:tracking.dataSendingStarted');
      } else if (raceStartTimeRef.current) {
        message = t('home:tracking.waitingForRace');
      } else {
        message = t('home:tracking.waitingForRaceNoTime');
      }

      toastSuccess(t('home:tracking.gpsActivated'), message);
      void AsyncStorage.removeItem(PENDING_BG_START_KEY).catch(() => { /* silent */ });
      // Never awaited into the catch below: the engine is already running, and a
      // throw here marked the UI "not tracking" over a live session.
      void analyticsService.markAsParticipant('start_tracking').catch(() => { /* silent */ });
      // Records its own start timestamp, so duration is computed by the service
      // and doesn't depend on gpsService session state.
      void analyticsService.logTrackingStarted({
        eventId,
        manualStart: raceData?.manual_start === 1,
        intervalSeconds: trackingParamsRef.current?.intervalSeconds,
      });
    } catch (error) {
      void analyticsService.logStartStep('failed', 'exception', raceReadyKey);
      setIsGPSActive(false);
      isGPSActiveRef.current = false;
      // Android: the app left the foreground before the engine could start (the
      // OS forbids starting the location service from the background). Re-arm
      // the start — the pendingStartRef listener resumes it on the next
      // foreground — instead of an error popup nobody sees in a pocket.
      if ((error as any)?.code === START_BACKGROUNDED_CODE) {
        pendingStartRef.current = true;
        pendingStartAtRef.current = Date.now();
        void AsyncStorage.setItem(PENDING_BG_START_KEY, JSON.stringify({
          participantId: homeData?.next_race_participant_app_id ?? participantId,
          eventId: homeData?.next_race_id ?? eventId,
          at: Date.now(),
        })).catch(() => { /* silent — the in-memory re-arm still works */ });
        toastError(t('home:errors.trackingFailed'), t('home:tracking.reopenToStart'));
        // The toast is invisible in a pocket. A notification at least reaches a
        // runner who checks the phone (or wears it on the wrist); tapping it opens
        // Livio and the armed start above runs on that foreground.
        Notifications.scheduleNotificationAsync({
          content: {
            title: t('home:tracking.notStartedTitle'),
            body: t('home:tracking.notStartedBody'),
            data: { type: 'start_backgrounded' },
          },
          trigger: null,   // deliver immediately
        }).catch(() => { /* silent — a failed notification must not break the start */ });
        return;
      }
      setStartErrorMessage(error instanceof Error ? error.message : t('home:errors.trackingFailed'));
    } finally {
      void gpsService.endStartWindow(startWindow);
      // A hung start that settles late must not clear a newer start's guard.
      if (startingAtRef.current === startedAt) startingRef.current = false;
    }
  }, [
    hasPermission,
    homeData,
    participantId,
    eventId,
    getServerTime,
    hasRaceStarted,
    startQueueProcessor,
    startRaceStartChecker,
    fetchHomeData,
    raceReadyKey,
    t,
    checkPowerSavingMode,
  ]);

  const startGPSTracking = useCallback(async () => {
    if (!participantId || !eventId) {
      void analyticsService.logStartStep('blocked', 'missing_ids', raceReadyKey);
      toastError(t('home:errors.missingInfo'), t('home:errors.missingInfoDescription'));
      return;
    }

    const isPowerSaving = await checkPowerSavingMode();
    console.log('Power Saving Mode:', isPowerSaving);
    if (isPowerSaving) {
      void analyticsService.logStartStep('blocked', 'power_saving', raceReadyKey);
      setShowPowerSavingModal(true);
      return;

    }

    // ✅ Android battery optimisation, at EVERY Start (2026-10-20). The
    // first-install prompt is asked once, ever, so a runner who dismissed it raced
    // with Android free to put Livio to sleep — the likely end of 8 Android
    // sessions that went silent before the gun. Not a hard block (OEM settings
    // vary and some phones cannot grant it): Allow opens the system dialog and the
    // start continues when the runner comes back; Start anyway continues as is.
    if (Platform.OS === 'android' && (await gpsService.isBatteryOptimized())) {
      const choice = await new Promise<'allow' | 'anyway' | 'cancel'>((resolve) => {
        batteryStartResolveRef.current = resolve;
        setShowBatteryStartModal(true);
      });
      if (choice === 'cancel') {
        // growth_v0.1: a start abandoned here is a funnel drop-off like the others
        void analyticsService.logStartStep('blocked', 'battery_optimization', raceReadyKey);
        return;
      }
      if (choice === 'allow') {
        try { await requestBatteryOptimizationExemption(); } catch { /* the start still goes on */ }
      }
    }

    // Warn for ANY start before the gun, not just >24h out.
    //
    // The threshold used to be EARLY_TRACKING_WARNING_HOURS (24), so a runner
    // starting 5-60 minutes early — by far the common case — saw nothing, while
    // the engine silently discarded every fix with PRESTART_SKIP. On 2026-09-05/06
    // that cost 8 participants their entire track: they started early, saw a green
    // "tracking" banner, waited, gave up and closed the app before the start. One
    // was 4.4 minutes from the gun.
    // Measured NOW, from the card countdown's start instant — not
    // next_race_in_hours, which is as old as the last Home load (developer
    // report 2026-10-29: "11 minutes" for a race 5-10 min away; and a tap just
    // after the gun still got "not started yet"). See msUntilStart.
    const msLeft = msUntilStart(raceStartMs, Date.now(), homeData?.next_race_in_hours);
    if (homeData?.manual_start !== 1 && msLeft > 0) {
      void analyticsService.logStartStep('blocked', 'early_modal', raceReadyKey);
      setEarlyMsLeft(msLeft);
      setShowEarlyTrackingModal(true);
      return;
    }

    await doStartGPSTracking();
  }, [participantId, eventId, homeData, raceStartMs, doStartGPSTracking, raceReadyKey, t]);

  // Opens the confirm popup (button now calls this instead of startGPSTracking)
  const confirmStartTracking = useCallback(() => {
    if (isStarting()) return; // tapped mid-start
    // ✅ A real Stop still draining (only the log retry → the start waits for it).
    if (trackingLifecycle.holder() === 'stop') {
      toastError(t('home:tracking.stopInProgressTitle'), t('home:tracking.stopInProgressBody'));
      return;
    }
    // A new tap is a new decision: a start left armed by an earlier blocked
    // attempt must not fire on a later foreground if this one is declined.
    pendingStartRef.current = false;
    osAskedFromPopupRef.current = false;
    void analyticsService.logStartStep('tap', undefined, raceReadyKey);
    // From here the Start gate owns permissions for this race: Get race-ready
    // must not pop up in the middle of the Start sequence (start line!).
    if (raceReadyKey) void raceReadyService.markShown(raceReadyKey);
    if (!participantId || !eventId) {
      toastError(t('home:errors.missingInfo'), t('home:errors.missingInfoDescription'));
      return;
    }
    setShowStartConfirmModal(true);
  }, [participantId, eventId, t, raceReadyKey]);

  // User taps "Yes" → close popup, run the real start flow
  const handleStartConfirmYes = useCallback(async () => {
    setShowStartConfirmModal(false);
    await startGPSTracking();
  }, [startGPSTracking]);

  // User taps "No" → just close, do nothing
  const handleStartConfirmNo = useCallback(() => {
    pendingStartRef.current = false;
    setShowStartConfirmModal(false);
  }, []);

  // ✅ User confirms early tracking — proceed anyway
  const handleEarlyTrackingConfirm = useCallback(async () => {
    setShowEarlyTrackingModal(false);
    await doStartGPSTracking();
  }, [doStartGPSTracking]);

  // ✅ User cancels early tracking — do nothing
  const handleEarlyTrackingCancel = useCallback(() => {
    pendingStartRef.current = false;
    setShowEarlyTrackingModal(false);
  }, []);

  // `opts` is optional and defensively typed: this function is also passed
  // straight to a Pressable's onPress (see the tracking button below), which
  // invokes it with a GestureResponderEvent. That object has no
  // raceAlreadyFinished property, so the flag reads as undefined and we fall
  // back to the AsyncStorage check — which is the correct behaviour for a
  // manual stop.
  const runStopGPSTracking = useCallback(async (opts?: { raceAlreadyFinished?: boolean; quiet?: boolean }) => {
    // ✅ FIRST — read the actual sent count from AsyncStorage BEFORE we tear
    //    anything down. When auto-stop fires after a background→active
    //    transition, the 1s sync interval hasn't run (JS suspended in bg), so
    //    React state `locationUpdateCount` may still be 0 even though
    //    Transistor sent dozens of locations. AsyncStorage is the source of
    //    truth — read it here so the stop-toast and log upload show real numbers.
    let actualSentCount = locationUpdateCount;
    try {
      const countStr = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY);
      if (countStr) {
        const parsed = parseInt(countStr);
        if (!isNaN(parsed) && parsed >= 0) actualSentCount = parsed;
      }
    } catch { /* silent — fall back to React state */ }

    // ✅ Ids of the session being STOPPED, read before teardown clears them
    // (M2, 2026-10-18 audit). Home's ids are whatever race home shows NOW — after
    // a mid-race home change (or an old session found on relaunch) that is a
    // different participant/race, and the stop-drain and the log upload went to
    // it. Home ids are only the fallback when no session params are stored.
    let stopParticipantId: string | null = participantId;
    let stopEventId: string | null = eventId;
    try {
      const sp = await getTrackingParams();
      if (sp?.participantId && sp?.eventId) {
        stopParticipantId = String(sp.participantId);
        stopEventId = String(sp.eventId);
      }
    } catch { /* silent — keep home ids */ }
    // ✅ No session params (a live-path finish already removed them): the
    // pending finish record holds the RIGHT ids (2026-11-26 final check). Home's
    // ids are only the last resort — on the Soupe Sunday home already offers the
    // Sunday registration, and Saturday's log was re-pointed at it.
    if (stopParticipantId === participantId && stopEventId === eventId) {
      try {
        const pf = JSON.parse((await AsyncStorage.getItem(PENDING_FINISH_KEY)) || 'null');
        if (pf?.participantId && pf?.eventId && !(await getTrackingParams())) {
          stopParticipantId = String(pf.participantId);
          stopEventId = String(pf.eventId);
        }
      } catch { /* silent — keep home ids */ }
    }
    // ✅ This Stop's session (2026-11-26 final check): an iOS Stop suspended
    // mid-drain that resumes after a NEW Start must not write its pending key,
    // logUploaded or counter clears into that new session.
    const startEpochAtStop = trackingLifecycle.startEpoch();
    const superseded = () => trackingLifecycle.startEpoch() !== startEpochAtStop;

    if (gpsWatchRef.current) {
      // ✅ Await full teardown before the log upload below. remove() →
      // _doFullStop() stops Transistor, appends the "🛑 Tracking stopped" entry,
      // and flushes — awaiting it guarantees that entry is in the buffer before
      // getFullTrackingLog() reads it, and that no late fix lands mid-upload.
      // try/catch so a teardown hiccup can't block the upload/toast.
      try { await gpsWatchRef.current.remove(); } catch { /* silent */ }
      gpsWatchRef.current = null;
    }

    // ✅ The log upload below runs only while Livio stays alive (2026-11-26
    // audit): swiped away — or suspended by iOS, the stopped engine no longer
    // keeps the app awake — during the drain, and the server never got the stop.
    // The watch cron could then push "Livio stopped tracking" to a runner who
    // meant to stop, and support had no log. Marked pending like a finish: the
    // drain-pending-finish effect uploads it on the next open / foreground
    // (deduped by LOG_UPLOADED_KEY); the upload below clears it. Written AFTER
    // the teardown, so that effect can tell it from a live session.
    if (stopParticipantId && stopEventId && !superseded()) {
      try {
        await AsyncStorage.setItem(PENDING_FINISH_KEY, JSON.stringify({ participantId: stopParticipantId, eventId: stopEventId }));
      } catch { /* silent — the upload below still runs */ }
    }

    if (queueProcessorRef.current) {
      clearInterval(queueProcessorRef.current);
      queueProcessorRef.current = null;
    }

    if (raceStartCheckRef.current) {
      clearInterval(raceStartCheckRef.current);
      raceStartCheckRef.current = null;
    }

    setIsGPSActive(false);
    isGPSActiveRef.current = false;
    isSendingDataRef.current = false;
    setIsSendingData(false);
    setCurrentLocation(null);
    trackingParamsRef.current = null;
    // NOTE: do NOT clear BACKGROUND_SENT_COUNT_KEY here — the stop-path drain
    // below (and finishBackgroundStop) still need it for an accurate total.
    // It's cleared at the very end of this function instead (see below).

    await stopBackgroundFetchKeepalive();

    // Skip the stop-path drain if the race already finished — the background
    // finish path (or the live finish path) already drained and tore down, so
    // re-draining here would only re-detect finished=1 and trigger a redundant
    // finishBackgroundStop/_doFullStop (idempotent, but produces a stray 🏆/🛑).
    // The auto-stop callers CLEAR RACE_FINISHED_KEY before calling us (to stop
    // their own 1s/AppState tick re-firing), so reading the key here always saw
    // false — the guard below never engaged, the stop-path drain re-ran, and
    // _uploadTrackingLogOnFinish fired a SECOND time. That produced 43 duplicate
    // rows in oc_tracking_logs_app on 2026-08-23 (28% of all rows), uploaded
    // 0-5s apart with identical counters. It also made every GPS-detected finish
    // report end_reason:'manual_stop' to analytics.
    // Callers that already consumed the key now tell us so explicitly.
    let raceAlreadyFinished = opts?.raceAlreadyFinished === true;
    if (!raceAlreadyFinished) {
      try { raceAlreadyFinished = (await AsyncStorage.getItem(RACE_FINISHED_KEY)) === '1'; } catch { /* silent */ }
    }

    // Drain if the race is still running OR anything is still queued. The
    // raceAlreadyFinished guard exists to avoid a redundant teardown, not to
    // abandon fixes: now that a failed drain correctly LEAVES fixes in the queue
    // (see locationService's data-loss guard), skipping this unconditionally on
    // the finish path would strand them. processQueue's own deferred-finish logic
    // only tears down once the queue is actually empty, so this is safe to run.
    const queuedBeforeStop = await locationQueueService.getQueueSize();
    if (stopParticipantId && stopEventId && (!raceAlreadyFinished || queuedBeforeStop > 0)) {
      // ✅ Keep draining until empty, a pass makes no progress, or ~30s pass —
      // see locationService.drainForStop (one processQueue() call used to leave
      // everything past 50 fixes behind: p1652 stopped with 173 queued).
      // processQueue bumps BACKGROUND_SENT_COUNT_KEY per drained fix, so the
      // live counter is re-read below instead of adding the return value.
      try {
        const drained = await locationService.drainForStop(stopParticipantId, stopEventId);
        if (drained > 0 && API_CONFIG.DEBUG) {
          console.log(`✅ Drained ${drained} queued locations on stop`);
        }
      } catch { /* silent */ }
    }

    const remaining = await locationQueueService.getQueueSize();

    // Re-read the counter — processQueue may have bumped it (and, on finish,
    // teardown may have cleared it). This is the authoritative post-drain total.
    try {
      const afterStr = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY);
      if (afterStr !== null) {
        const parsedAfter = parseInt(afterStr);
        // Only accept a HIGHER value. If the finish path already tore down and
        // cleared the counter mid-drain, this read could be low/absent — never
        // let that pull the total below what we captured pre-drain.
        if (!isNaN(parsedAfter) && parsedAfter > actualSentCount) actualSentCount = parsedAfter;
      }
    } catch { /* silent */ }

    // On the background-finish path the counter was already cleared by
    // _doFullStop; fall back to the preserved final total so the toast matches
    // the DB (12), not stale state.
    try {
      const finalStr = await AsyncStorage.getItem(FINAL_SENT_COUNT_KEY);
      if (finalStr !== null) {
        const pf = parseInt(finalStr);
        if (!isNaN(pf) && pf > actualSentCount) actualSentCount = pf;
      }
    } catch { /* silent */ }

    setQueuedCount(remaining);
    trackingLifecycle.touchStop();   // milestone: drained — still alive

    if (stopParticipantId && stopEventId && !superseded()) {
      try {
        // ✅ If the background auto-stop path already uploaded the log when the
        // finish was crossed (LOG_UPLOADED_KEY === '1'), skip re-uploading. For a
        // manual stop, or a finish crossed while foregrounded, the flag is unset
        // and we upload here as before.
        // ✅ The final counts travel with the pending retry (re-audit): if Livio
        // dies during the upload below, the retry used to send totalSent=0 —
        // the counter is cleared at the end of this Stop.
        await AsyncStorage.setItem(PENDING_FINISH_KEY, JSON.stringify({
          participantId: stopParticipantId, eventId: stopEventId, sent: actualSentCount, queued: remaining,
        }));
        // Settled = uploaded, or nothing (left) to upload → the pending retry goes.
        let logSettled = true;
        const alreadyUploaded = await AsyncStorage.getItem(LOG_UPLOADED_KEY);
        if (!isLogUploadTaken(alreadyUploaded)) {
          const logs = await getFullTrackingLog();
          if (logs.length > 0) {
            // Claim BEFORE the network call, mirroring _uploadTrackingLogOnFinish.
            // Setting the flag only afterwards left a multi-second window in which
            // the background finish path read "not uploaded" and uploaded the same
            // log again — the duplicate rows seen on 2026-08-23. Released again if
            // the save fails so the other path can still retry.
            // A recoverable claim (gpsService LOG_CLAIM_STALE_MS): '1' only once confirmed.
            const myClaim = logClaimValue();
            await AsyncStorage.setItem(LOG_UPLOADED_KEY, myClaim);
            const uploaded = await locationService.saveStopLog(
              stopParticipantId,
              stopEventId,
              logs,
              actualSentCount,   // ✅ was: locationUpdateCount
              remaining,
            );
            if ((await AsyncStorage.getItem(LOG_UPLOADED_KEY)) !== myClaim) {
              logSettled = false;   // a new Start took over: its flag and pending key are not ours
            } else if (uploaded === false) {
              logSettled = false;
              try { await AsyncStorage.removeItem(LOG_UPLOADED_KEY); } catch { /* silent */ }
            } else {
              await AsyncStorage.setItem(LOG_UPLOADED_KEY, '1');
            }
          }
        } else if (alreadyUploaded !== '1') {
          // Another upload is still running: it owns the outcome; keep the retry.
          logSettled = false;
        }
        if (logSettled) {
          await AsyncStorage.removeItem(PENDING_FINISH_KEY);
          await clearUploadedTrackingLog();
        }
      } catch { /* silent */ }
    }

    fetchHomeData();

    // quiet: an earlier day's session retired by the screen — its own toast says why.
    if (!opts?.quiet) {
      toastSuccess(
        t('home:tracking.gpsStopped'),
        t('home:tracking.trackingStopped', {
          sent: actualSentCount,   // ✅ was: locationUpdateCount
          queued: remaining,
        })
      );
    }
    
    // Both actualSentCount and remaining are final at this point (post-drain,
    // post-fallback reads). On a background finish this is usually a no-op:
    // gpsService.finishBackgroundStop already consumed the session token.
    void analyticsService.logTrackingCompleted({
      endReason: raceAlreadyFinished ? 'finish_crossed' : 'manual_stop',
      pointsSent: actualSentCount,
      queuedRemaining: remaining,
      // Race context: tracking_started already sends event_id, so without these
      // a completed session could not be tied back to the race it belonged to.
      eventId: stopEventId,
      raceName: sessionRaceName ?? homeData?.next_race_name,
    });
    setSessionRaceName(undefined);

    if (!superseded()) {
      AsyncStorage.removeItem(BACKGROUND_SENT_COUNT_KEY).catch(() => { });
      AsyncStorage.removeItem(FINAL_SENT_COUNT_KEY).catch(() => { });
      setLocationUpdateCount(0);
    }

    // ✅ Anything the stop-drain could not send is handed to the leftover drain
    // (it parks the queue now that the session is over, and keeps retrying on
    // later launches/foregrounds) instead of sitting until the next Start
    // deleted it.
    // Called even when the live queue is empty: a finish found during a drain
    // parks the unsent rest as leftovers before this runs [#FINISH-PARK-BACKLOG],
    // and they must not wait for the next foreground. No-op when nothing is parked;
    // never sends a live session's own fixes.
    void locationService.drainOrphans();
  }, [locationUpdateCount, participantId, eventId, sessionRaceName, t]);

  // ✅ ONE Stop at a time, app-wide (2026-11-26 audit — see trackingLifecycle).
  // A second Stop tapped while the first tore the engine down, or the 1 s finish
  // tick and the foreground handler both seeing raceFinished, ran the whole stop
  // twice (two drains, two log uploads, two toasts). And while a Stop drained /
  // uploaded, Start was already back on screen; a restart then had the old Stop
  // set logUploaded=1 and wipe the sent counter of the NEW session. The claim is
  // synchronous, so a second caller in the same tick gets nothing; Start is
  // refused until the Stop is done (confirmStartTracking / doStartGPSTracking).
  // Resolves true when THIS call ran the Stop, false when another one held it.
  const stopGPSTracking = useCallback(async (opts?: { raceAlreadyFinished?: boolean; quiet?: boolean }): Promise<boolean> => {
    // ✅ The old-log retry never costs a Stop (2026-11-26 re-audit): the finish
    // Stop was refused while it uploaded and the finish flag was lost; "Stop
    // anyway" did nothing. Wait for it (≤ LOG_RETRY_WAIT_MS); only another real
    // Stop refuses this one.
    // ✅ Busy at once, and only ONE of several Stops waiting here runs (2026-11-26
    // second audit): the finish tick + the foreground handler, or a double
    // "Stop anyway", both waited and then both ran — the second a full Stop with
    // home's ids and an extra toast. A Stop begun by anyone during the wait
    // (the stop epoch moved) means this one has nothing left to do.
    setIsStopping(true);
    const epochBeforeWait = trackingLifecycle.stopEpoch();
    await trackingLifecycle.waitForLogRetry();
    const release = trackingLifecycle.stopEpoch() === epochBeforeWait ? trackingLifecycle.beginStop() : null;
    if (!release) {
      // Leave "Stopping…" to the Stop that runs; clear it only if none does.
      if (trackingLifecycle.holder() !== 'stop') setIsStopping(false);
      return false;
    }
    // ✅ A Stop whose await never settles frees the lock after STOP_STUCK_MS
    // (trackingLifecycle); "Stopping…" goes with it, or the button kept saying
    // Stopping while it already acted as Start / Stop again (2026-11-26 review).
    const stuck = setTimeout(() => setIsStopping(false), STOP_STUCK_MS);
    // ✅ Suspended by iOS (phone locked) mid-drain is not "hung": coming back
    // to the foreground refreshes the lock before any new Start can be tapped.
    const alive = AppState.addEventListener('change', (st) => { if (st === 'active') trackingLifecycle.touchStop(); });
    try {
      await runStopGPSTracking(opts);
    } finally {
      alive.remove();
      clearTimeout(stuck);
      release();
      setIsStopping(false);
    }
    return true;
  }, [runStopGPSTracking]);
  endFinishedStartRef.current = stopGPSTracking;

  // ✅ Stop pressed BEFORE the gun → confirm first. Sep-Oct 2026: 12 runners
  // started early, stopped before the start (nothing is sent pre-gun, so it
  // looked like nothing was happening), never restarted — and then finished the
  // race per RaceResult with no live track at all.
  // ✅ AFTER the gun (or with manual_start) Stop is confirmed too (M4, 2026-10-18
  // audit). It used to be one tap, and it is irreversible: once a stop log
  // exists home hides Start for that race, so a pocket tap or a mis-tap mid-race
  // ended the live track for good. Same dialog, post-gun copy.
  // ✅ Shown in the app's own notif* modal (2026-10-19) instead of Alert.alert.
  const confirmStopTracking = useCallback(() => {
    setStopConfirmMode(hasRaceStarted() ? 'after' : 'before');
  }, [hasRaceStarted]);

  // "Stop anyway" → close the popup, run the real stop flow
  const handleStopConfirmYes = useCallback(() => {
    setStopConfirmMode(null);
    void stopGPSTracking();
  }, [stopGPSTracking]);

  // "Keep tracking" → just close, tracking keeps running
  const handleStopConfirmNo = useCallback(() => {
    setStopConfirmMode(null);
  }, []);

  // Tracking ended by itself while a popup was open (finish crossed, stale
  // stop) → close it, so "Stop anyway" cannot run the stop flow a second time
  // and "Start Now" cannot switch on sending for a session that is over.
  useEffect(() => {
    if (!isGPSActive) {
      setStopConfirmMode(null);
      setShowOverrideModal(false);
    }
  }, [isGPSActive]);

  const manualStartSending = useCallback(() => {
    setShowOverrideModal(true);
  }, []);

  // "Start Now" → close, start sending immediately
  const handleOverrideConfirm = useCallback(() => {
    setShowOverrideModal(false);
    isSendingDataRef.current = true;
    setIsSendingData(true);
    toastSuccess(t('home:tracking.manualStart'), t('home:tracking.manualStartMessage'));
  }, [t]);

  // "Cancel" → just close
  const handleOverrideCancel = useCallback(() => {
    setShowOverrideModal(false);
  }, []);

  // Settles the start-time battery popup exactly once.
  const resolveBatteryStart = useCallback((choice: 'allow' | 'anyway' | 'cancel') => {
    setShowBatteryStartModal(false);
    const resolve = batteryStartResolveRef.current;
    batteryStartResolveRef.current = null;
    resolve?.(choice);
  }, []);
  const handleBatteryStartAllow = useCallback(() => resolveBatteryStart('allow'), [resolveBatteryStart]);
  const handleBatteryStartAnyway = useCallback(() => resolveBatteryStart('anyway'), [resolveBatteryStart]);
  const handleBatteryStartCancel = useCallback(() => resolveBatteryStart('cancel'), [resolveBatteryStart]);

  const handleStartErrorClose = useCallback(() => {
    setStartErrorMessage(null);
  }, []);

  // ==================== EFFECTS ====================

  // Initialize on mount
  useEffect(() => {
    initializeScreen();
  }, [initializeScreen]);

  // Battery optimization used to be prompted here on FIRST LAUNCH — before the
  // user had done anything, the same cold ask that cost us notifications. It
  // now lives in Get race-ready (after connecting to a race) and in the home
  // readiness card, both of which read the real exemption state instead of a
  // one-shot flag. The first-launch modal and its handlers were removed (nothing
  // triggered them any more).

  // Countdown timer + background sent count sync + queue count sync
  useEffect(() => {
    if (!isGPSActive) return;
    const interval = setInterval(async () => {
      // ✅ The background closed a session older than 24 h: back to Start, like
      // the restore below does. Not a Stop: nothing is uploaded.
      if (!trackingLifecycle.isStarting() && takeStaleClose() && !(await isTracking())) {
        setIsGPSActive(false);
        isGPSActiveRef.current = false;
        isSendingDataRef.current = false;
        setIsSendingData(false);
        setLocationUpdateCount(0);
        setCurrentLocation(null);
        gpsWatchRef.current = null;
        trackingParamsRef.current = null;
        setSessionRaceName(undefined);
        if (queueProcessorRef.current) { clearInterval(queueProcessorRef.current); queueProcessorRef.current = null; }
        if (raceStartCheckRef.current) { clearInterval(raceStartCheckRef.current); raceStartCheckRef.current = null; }
        void locationService.drainOrphans();
        fetchHomeData();
        return;
      }
      calculateTimeUntilRace();

      // ✅ Sync locationUpdateCount from background task's AsyncStorage counter.
      try {
        const countStr = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY);
        if (countStr) setLocationUpdateCount(parseInt(countStr));
      } catch { /* silent */ }

      // ✅ Sync queuedCount — read the lightweight count key written by
      // locationQueueService on every addToQueue/removeFromQueue call.
      // Avoids parsing the full queue JSON on every 1s tick.
      try {
        const queueCountStr = await AsyncStorage.getItem(QUEUE_COUNT_KEY);
        if (queueCountStr !== null) setQueuedCount(parseInt(queueCountStr) || 0);
      } catch { /* silent */ }

      // ✅ GPS health — written from native/headless contexts that cannot see
      // React state, so AsyncStorage is the only channel. Drives the warning
      // banner below. Empty string = healthy.
      try {
        const health = await AsyncStorage.getItem(GPS_HEALTH_KEY);
        setGpsHealth(health ?? '');

        // Notify ONCE per session. A banner alone is useless to a runner with
        // the phone in a pocket for hours — which is precisely the population
        // this failure hits. Ref-guarded so the 1s tick cannot spam.
        if (health && !gpsHealthNotifiedRef.current) {
          gpsHealthNotifiedRef.current = true;
          Notifications.scheduleNotificationAsync({
            content: {
              title: t('home:gpsHealth.notificationTitle'),
              body: t('home:gpsHealth.notificationBody'),
            },
            trigger: null,   // deliver immediately
          }).catch(() => { /* silent — a failed notification must not break tracking */ });
        }
        if (!health) gpsHealthNotifiedRef.current = false;   // re-arm after recovery
      } catch { /* silent */ }

      // ✅ Sync tracking logs — DEBUG only
      if (API_CONFIG.DEBUG) {
        try {
          const logsStr = await AsyncStorage.getItem(TRACKING_LOG_KEY);
          if (logsStr) setTrackingLogs(JSON.parse(logsStr));
        } catch { /* silent */ }
      }

      // ✅ Auto-stop when participant crosses finish line.
      // Background task sets RACE_FINISHED_KEY='1' when distance_to_finish_km===0.
      // We read it here in the 1s timer so stopGPSTracking() runs in React context
      // (cannot call it from the background task JS context directly).
      // Clear the flag first to prevent double-trigger on next tick.
      try {
        const raceFinished = await AsyncStorage.getItem(RACE_FINISHED_KEY);
        if (raceFinished === '1') {
          await AsyncStorage.removeItem(RACE_FINISHED_KEY);
          // ✅ Never lose the finish (2026-11-26 re-audit): a Stop refused
          // (lock still held after its wait) put the flag back so the next tick
          // retries — unless a real Stop is already ending this session.
          if (!(await stopGPSTracking({ raceAlreadyFinished: true })) && trackingLifecycle.holder() !== 'stop') {
            await AsyncStorage.setItem(RACE_FINISHED_KEY, '1');
          }
        }
      } catch { /* silent */ }

    }, 1000);
    return () => clearInterval(interval);
  }, [isGPSActive, calculateTimeUntilRace, stopGPSTracking, fetchHomeData]);

  // ✅ Cleanup on unmount.
  //
  // CRITICAL: do NOT call gpsWatchRef.current.remove() here. Some React
  // Navigation configurations unmount HomeScreen when the user navigates to
  // another screen, and calling remove() in that case stops Transistor — so
  // when the user navigates back, tracking has silently died.
  //
  // Tracking is intended to persist across screen mounts. It is stopped only
  // by:
  //   • Explicit user action (Stop Tracking button → stopGPSTracking)
  //   • Auto-stop after the finish line (RACE_FINISHED_KEY → stopGPSTracking)
  //   • App process termination (OS tears down Transistor's foreground service)
  //
  // On unmount we DO detach the UI-only foreground watch (so the GPS chip
  // isn't kept warm on a defunct screen) and clear the screen-scoped timers.
  // Transistor's background service keeps running.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (queueProcessorRef.current) clearInterval(queueProcessorRef.current);
      if (raceStartCheckRef.current) clearInterval(raceStartCheckRef.current);
      // Detach the foreground UI watch (does NOT stop Transistor).
      detachUi().catch(() => { /* silent */ });
    };
  }, []);

  // ✅ Restore tracking state on mount.
  //
  // If the user started tracking, navigated away, and came back, Transistor
  // is still running (we don't stop it on unmount any more). But this fresh
  // HomeScreen mount has isGPSActive=false, gpsWatchRef.current=null, and no
  // attached UI callback. This effect detects the existing session and wires
  // everything back up so the screen shows the correct state and the Stop
  // button works.
  const hasRestoredRef = useRef(false);
  // ✅ Re-run the restore when a Start finished on an unmounted HomeScreen
  // (trackingLifecycle.notifySessionStarted, 2026-11-26 audit).
  const [restoreNonce, setRestoreNonce] = useState(0);
  // A restore is running / just settled — the previous-day check below waits
  // for it (it must not stop a session the restore is still wiring up).
  const restoreInFlightRef = useRef(false);
  const [restoreSettled, setRestoreSettled] = useState(0);
  useEffect(() => trackingLifecycle.onSessionStarted(() => {
    hasRestoredRef.current = false;
    setRestoreNonce((n) => n + 1);
  }), []);

  useEffect(() => {
    if (hasRestoredRef.current) return;
    let cancelled = false;

    const restore = async () => {
      try {
        const active = await isTracking();
        if (!active || cancelled) return;

        const params = await getTrackingParams();
        if (!params || cancelled) return;

        // ✅ Claimed only now, after the last await that can be "cancelled"
        // (second audit): set before getTrackingParams, home data landing in
        // between re-ran this effect — the new run saw "restored", the old one
        // "cancelled", and Start showed over a running engine.
        hasRestoredRef.current = true;

        // ✅ A session whose gun is more than a day old is not "the race in
        // progress" — it was never stopped (DNF, missed finish, force-quit). Do
        // not bring it back: it would send today's fixes into that old race and
        // show its Stop button instead of today's Start (H1, 2026-10-18 audit).
        // Same rule as gpsService's cold-boot rehydrate, which a warm reopen
        // never runs. Its unsent fixes are parked and uploaded by drainOrphans.
        if (isStaleSession(params, Date.now())) {
          if (API_CONFIG.DEBUG) console.log('🧹 Stored session older than 24h — stopping instead of restoring');
          await stopStaleSession();
          void locationService.drainOrphans();
          return;
        }

        if (API_CONFIG.DEBUG) console.log('🔄 Restoring active tracking session');
        setSessionRaceName(params.raceName);

        // Restore tracking flags.
        setIsGPSActive(true);
        isGPSActiveRef.current = true;

        if (params.intervalSeconds) {
          setSendingInterval(params.intervalSeconds);
        }

        if (params.raceStartTime) {
          const rt = new Date(params.raceStartTime);
          if (!isNaN(rt.getTime())) {
            setRaceStartTime(rt);
            raceStartTimeRef.current = rt;
          }
        }

        // If the race has already started, the sending state should reflect that.
        const started =
          params.manualStart === 1 ||
          (params.raceStartTime !== null &&
            params.raceStartTime !== undefined &&
            Date.now() >= new Date(params.raceStartTime).getTime());
        if (started) {
          isSendingDataRef.current = true;
          setIsSendingData(true);
        }

        // Restore the stop handle so the Stop Tracking button works on this
        // new screen instance. stopWatching is the same teardown the original
        // remove() would have called.
        gpsWatchRef.current = { remove: stopWatching };

        // Restore the watchdog's params reference (used by AppState handler).
        trackingParamsRef.current = {
          intervalSeconds: params.intervalSeconds ?? 30,
          notificationTitle: t('home:tracking.backgroundNotificationTitle'),
          notificationBody: t('home:tracking.backgroundNotificationBody'),
        };

        // ✅ Re-arm the SDK for THIS JS context before anything else. On a warm
        // reopen after a swipe-away the gpsService module is not re-evaluated,
        // so the module-level rehydrate never runs and ready() is never called
        // here — the engine records to its own database and JS hears nothing.
        // This is what actually restores delivery; re-registering listeners
        // alone does not. It also re-attaches the listeners itself.
        await rehydrateTracking();

        // ✅ rehydrateTracking can END the session itself (2026-11-26 audit): its
        // stale rule also judges a session with no stored gun by when Start was
        // pressed, which the check above cannot see. This screen then kept
        // "Tracking active" + Stop over a stopped engine, hiding today's Start.
        // Session gone (and not a finish the 1 s tick still has to close) →
        // undo the restore; its leftovers go to drainOrphans.
        if (!(await isTracking()) && (await AsyncStorage.getItem(RACE_FINISHED_KEY)) !== '1') {
          setIsGPSActive(false);
          isGPSActiveRef.current = false;
          isSendingDataRef.current = false;
          setIsSendingData(false);
          gpsWatchRef.current = null;
          trackingParamsRef.current = null;
          setSessionRaceName(undefined);
          hasRestoredRef.current = false;
          void locationService.drainOrphans();
          return;
        }

        // Re-attach the foreground UI callback so live lat/lon updates resume
        // on this screen instance. Transistor's background sends continue
        // independently of this — this only drives the screen display.
        await attachUi(async (gpsPosition) => {
          if (!isGPSActiveRef.current) return;
          setCurrentLocation({
            lat: gpsPosition.latitude,
            lon: gpsPosition.longitude,
          });
          const shouldSend = hasRaceStarted();
          if (shouldSend && !isSendingDataRef.current) {
            isSendingDataRef.current = true;
            setIsSendingData(true);
          }
        }, params.intervalSeconds ?? 30);

        // Restart the screen-scoped timers (these are cleared on unmount).
        startQueueProcessor();
        if (params.manualStart !== 1) {
          startRaceStartChecker();
        }
      } catch (err) {
        if (API_CONFIG.DEBUG) console.error('❌ Restore tracking state failed:', err);
      }
    };

    restoreInFlightRef.current = true;
    restore().finally(() => {
      restoreInFlightRef.current = false;
      setRestoreSettled((n) => n + 1);
    });

    return () => {
      cancelled = true;
    };
  }, [hasRaceStarted, startQueueProcessor, startRaceStartChecker, t, restoreNonce]);

  // ✅ A session from an EARLIER DAY while home offers today's race to a
  // different registration (2026-11-26 audit, Trail de la Soupe Challenge: one
  // registration per day, Sunday's gun only 19.5 h / 21 h after Saturday's, so
  // the 24 h stale rule let an unclosed Saturday session take over Sunday). The
  // rule is precise on purpose — see isPreviousDaySession; it is NOT the
  // rejected "home offers another race" stop (still-on-course runners). Stopped
  // through the normal Stop: queued fixes drain, the log uploads, leftovers go
  // to drainOrphans. Checked once home has answered and the restore settled.
  const stopForPreviousDayRef = useRef(stopGPSTracking);
  stopForPreviousDayRef.current = stopGPSTracking;
  useEffect(() => {
    if (!isGPSActive || !homeData || restoreInFlightRef.current || !serverTimeOffsetKnownRef.current) return;
    let cancelled = false;
    void (async () => {
      try {
        if (isStarting() || trackingLifecycle.isStopping()) return;
        const params = await getTrackingParams();
        if (cancelled || !isGPSActiveRef.current) return;
        // Still sending on an overnight course → not stale (see isPreviousDaySession).
        const activity = await getSessionActivity();
        if (cancelled || !isPreviousDaySession(params, homeData, Date.now(), serverTimeOffsetRef.current, activity)) return;
        await addLog('🧹', `Session from an earlier day (participant ${params?.participantId}) — home offers participant ${homeData.next_race_participant_app_id} today, no send for ${activity.lastSentAt ? Math.round((Date.now() - activity.lastSentAt) / 60000) + ' min' : 'the whole session'}; stopped`);
        // Only when THIS call stopped it: another Stop running already says its own thing.
        if (await stopForPreviousDayRef.current({ quiet: true })) {
          toastSuccess(t('home:tracking.previousDayStoppedTitle'), t('home:tracking.previousDayStoppedBody'));
        }
      } catch { /* silent — this check must never break tracking */ }
    })();
    return () => { cancelled = true; };
  }, [homeData, isGPSActive, restoreSettled, t]);

  // NOTE (2026-10-18 audit): there is deliberately NO "home offers a different
  // race → stop the live session" check here. home_api drops a race once its
  // end_time passes (and computes end_time on day 1 for overnight events), so a
  // runner still on course late, with any other registration, would be stopped
  // silently mid-race. Old never-stopped sessions are caught by age instead
  // (isStaleSession, >24h after the gun) in the restore above and on cold boot.

  // ✅ RESUME A PENDING START WHEN THE RUNNER COMES BACK FROM SETTINGS.
  //
  // The permission modal's button closes the modal and sends the runner to the
  // OS Location page. Granting "Allow all the time" there and returning used to
  // land on a stopped tracker — the main AppState listener below handles the
  // power-saving modal and the isGPSActive watchdog, but had no branch for a
  // start waiting on permission, so the runner had to tap START and confirm
  // again. At the start line that is the worst moment to repeat yourself.
  //
  // Deliberately its own listener rather than a branch in the effect below:
  // that one already depends on eight values and re-subscribes whenever any of
  // them changes. doStartGPSTracking is read through a ref so this effect can
  // subscribe once and never churn.
  const doStartGPSTrackingRef = useRef(doStartGPSTracking);
  doStartGPSTrackingRef.current = doStartGPSTracking;
  // The return-from-Settings listener below is set up once ([] deps), when
  // homeData — and so eventId — is still null; read the race id through a ref.
  // The race-ready key (custom_<id> for custom events), like every start_step.
  const eventIdRef = useRef(raceReadyKey);
  eventIdRef.current = raceReadyKey;
  // True while the popup's own button is waiting on the OS permission request.
  // The OS dialog / Android 11+ Location page sends the app to the background
  // and back, so the listener below would log the SAME answer a second time.
  const inlineRequestRef = useRef(false);
  // When it started: a request that never settles must not mute the return
  // listener for the rest of the session (the runner would face a bare screen).
  const inlineRequestAtRef = useRef(0);

  useEffect(() => {
    // Only a REAL trip out of the app (Settings, the OS Location page) counts:
    // inactive → active is Control Center, a notification banner pulled down,
    // or an OS alert — the runner fixed nothing, and acting on it re-showed
    // (or started) out of nowhere.
    let sawBackground = false;
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background') { sawBackground = true; return; }
      if (next !== 'active') return;
      const cameBack = sawBackground;
      sawBackground = false;
      if (!cameBack || !pendingStartRef.current) return;

      void (async () => {
        try {
          const perms = await gpsService.getPermissionState();
          setHasPermission(perms.foreground);
          const servicesOn = await gpsService.isLocationServiceEnabled();
          // Precise location too (same gate as doStartGPSTracking): coming back
          // from a precise block with it still off is not "fixed".
          const preciseOk = perms.foreground && perms.background && servicesOn
            ? (await readPrecise()) !== false : true;

          const satisfied = perms.foreground && perms.background && servicesOn && preciseOk;

          // Re-check after the awaits: the popup's own button may have been
          // answered meanwhile and already started (or the runner cancelled).
          // Acting on the stale check started tracking a second time.
          if (!pendingStartRef.current) return;

          if (satisfied) {
            // Armed too long ago: not what the runner is doing now — disarm.
            if (Date.now() - pendingStartAtRef.current > PENDING_START_MAX_MS) {
              pendingStartRef.current = false;
              setShowLocationPermissionModal(false);
              return;
            }
            if (!inlineRequestRef.current) {
              void analyticsService.logStartStep('permission_result', 'granted_on_return', eventIdRef.current);
            }
            // Clear FIRST — the inline-grant path can resolve for the same
            // grant, and whichever runs second must find nothing pending.
            pendingStartRef.current = false;
            setShowLocationPermissionModal(false);
            await doStartGPSTrackingRef.current();
            return;
          }

          // Came back without granting. The button already dismissed the modal,
          // so without this the runner faces a bare screen and no explanation
          // of why tracking still is not running. Put it back and stay armed.
          // The popup's own permission request is still running (iOS asks in
          // two steps; answering the first one brings the app back to the
          // foreground): that request owns the outcome and puts the popup
          // back itself if the runner says no. Re-showing it here flashed the
          // popup between the two OS questions.
          if (inlineRequestRef.current && Date.now() - inlineRequestAtRef.current < 60_000) return;
          void analyticsService.logStartStep('permission_result', 'still_blocked_on_return', eventIdRef.current);
          // Re-show with the CURRENT problem: e.g. "denied" → granted only
          // "While using" now needs the "Always" text and route, not "denied".
          // Same order as the Start gate: the phone-wide switch first (with it
          // off iOS reports the permission as denied), then the permission.
          setPermissionBlockReason(!servicesOn ? 'location_off' : !perms.foreground ? 'denied' : !perms.background ? 'no_background_perm' : 'precise');
          setPermissionCanAskAgain(perms.canAskAgain);
          pendingStartAtRef.current = Date.now();   // re-armed: still at it
          // This is the Start popup again — never the mid-race wording.
          setPermissionModalMidRace(false);
          setPermissionModalNoFix(false);
          setShowLocationPermissionModal(true);
        } catch { /* silent — a later foreground retries */ }
      })();
    });

    return () => sub.remove();
  }, []);

  // ✅ Cold start after a killed backgrounded start (2026-10-20 re-check). The
  // listener above only fires on a background→active CHANGE; when Android killed
  // the process, the next open is a fresh launch with pendingStartRef=false, so
  // "Open Livio to start tracking" started nothing. Checked once, on the first
  // home answer; the key is consumed either way.
  const coldPendingCheckedRef = useRef(false);
  useEffect(() => {
    if (coldPendingCheckedRef.current || !homeData) return;
    coldPendingCheckedRef.current = true;
    void (async () => {
      try {
        const raw = await AsyncStorage.getItem(PENDING_BG_START_KEY);
        if (!raw) return;
        await AsyncStorage.removeItem(PENDING_BG_START_KEY);
        let pending: any = null;
        try { pending = JSON.parse(raw); } catch { return; }
        if (isGPSActiveRef.current || !shouldResumePendingStart(pending, homeData, Date.now())) return;
        await doStartGPSTrackingRef.current();
      } catch { /* silent — the runner can still press Start */ }
    })();
  }, [homeData]);

  // ✅ Start reminders — see startReminderService. Re-planned on every home
  // answer and tracking change; Start not offered or tracking running → none.
  useEffect(() => {
    const gun = homeData?.next_race_date && homeData?.next_race_time && serverTimeOffsetKnownRef.current
      // 00:00 / 00:01 is a placeholder (the organiser has not set the real gun
      // time yet — 27 of 151 upcoming distances on 2026-10-19; same rule as
      // raceStartMs): no reminders, they would ring at 23:50 the night before.
      && !/^00:0[01](:00)?$/.test(String(homeData.next_race_time).trim())
      ? computeRaceStartTime(homeData.next_race_date, homeData.next_race_time, serverTimeOffsetRef.current)
      : null;
    void startReminderService.sync({
      gun,
      eligible: homeData?.show_start_track === 1 && !!homeData?.next_race_participant_app_id && !isGPSActive,
      // ✅ Owner of the reminders (re-audit 2026-11-26): a personal-event
      // delete / edit cancels them only when it is this race.
      participantId: homeData?.next_race_participant_app_id ?? null,
      // ✅ An unclosed session from an earlier day for another registration does
      // not suppress today's reminders (see startReminderService.isOtherDaySession).
      startOffered: homeData?.show_start_track === 1 && !!homeData?.next_race_participant_app_id,
      eventTzOffsetMs: serverTimeOffsetKnownRef.current ? serverTimeOffsetRef.current : null,
      texts: {
        preTitle: t('home:reminders.preTitle'),
        preBody: t('home:reminders.preBody'),
        postTitle: t('home:reminders.postTitle'),
        postBody: t('home:reminders.postBody'),
      },
    });
  }, [homeData, isGPSActive, t]);

  // App state changes
  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextAppState => {
      if (appState.current.match(/inactive|background/) && nextAppState === 'active') {
        if (showPowerSavingModal) {
          (async () => {
            const stillSaving = await checkPowerSavingMode();
            if (!stillSaving) setShowPowerSavingModal(false);
          })();
        }

        // ✅ No home-id requirement here any more: the ids come from the running
        // session (below), so a restored session whose home data has not loaded
        // — or no longer shows its race — still gets the watchdog and the drain.
        if (isGPSActive) {
          // ✅ FIX 2: Check the race-finished flag FIRST, before the watchdog.
          // If auto-stop already fired in the background while the app was
          // closed, calling ensureBackgroundTaskAlive first would restart
          // Transistor for ~70ms and send one unwanted coordinate before
          // stopGPSTracking finally tears everything down. Doing the check
          // first means: if the race is over, we stop cleanly and skip the
          // watchdog/queue work entirely.
          (async () => {
            try {
              const raceFinished = await AsyncStorage.getItem(RACE_FINISHED_KEY);
              if (raceFinished === '1') {
                await AsyncStorage.removeItem(RACE_FINISHED_KEY);
                // Same rule as the 1 s tick: a refused finish Stop keeps its flag.
                if (!(await stopGPSTracking({ raceAlreadyFinished: true })) && trackingLifecycle.holder() !== 'stop') {
                  await AsyncStorage.setItem(RACE_FINISHED_KEY, '1');
                }
                return;
              }

              // ✅ The RUNNING session's ids and settings, not home's (M2,
              // 2026-10-18 audit): home can show another race (today's
              // participant id) while an old/ongoing session runs, and the
              // watchdog re-stores params — it used to re-point the session at
              // home's race. Home values are only the fallback with no params.
              const sp = await getTrackingParams();
              const wPid = sp?.participantId ?? participantId;
              const wEid = sp?.eventId ?? eventId;
              if (!wPid || !wEid) return;

              // Race still running — watchdog + queue drain.
              if (trackingParamsRef.current) {
                ensureBackgroundTaskAlive(
                  String(wPid),
                  String(wEid),
                  sp?.intervalSeconds ?? trackingParamsRef.current.intervalSeconds,
                  sp ? sp.categoryId : homeData?.next_race_category_id,
                  sp ? (sp.raceStartTime ?? null) : (raceStartTimeRef.current?.toISOString() ?? null),
                  sp ? sp.manualStart : homeData?.manual_start,
                  trackingParamsRef.current.notificationTitle,
                  trackingParamsRef.current.notificationBody,
                  sp ? sp.raceName : homeData?.next_race_name,
                ).then(alive => {
                  if (API_CONFIG.DEBUG) console.log('🔍 Background task alive:', alive);
                });
              }

              // drain the backlog; counter is maintained inside processQueue now
              await locationService.processQueue(String(wPid), String(wEid));
              await loadQueueSize();
            } catch { /* silent */ }
          })();
        }
      }
      appState.current = nextAppState;
    });

    return () => subscription.remove();
  }, [isGPSActive, participantId, eventId, loadQueueSize, stopGPSTracking, showPowerSavingModal, homeData?.next_race_category_id, homeData?.manual_start]);

  // Smart polling with version check
  const handleFanPress = useCallback(async () => {
    const alreadyPrompted = await fanEmailStorage.hasBeenPrompted();
    const localCustomerId = await tokenService.getCustomerId();

    if (alreadyPrompted || localCustomerId) {
      analyticsService.logInteraction(ANALYTICS_SCREENS.HOME, ANALYTICS_BUTTONS.FAN_MODE);
      // Already asked once on this device — skip modal, go straight in
      navigation.navigate('FanScreen'); // swap for your real fan destination
      return;
    }

    setShowFanEmailModal(true);
  }, [navigation]);

  useFocusEffect(
    useCallback(() => {
      const checkTokenAndPoll = async () => {
        const token = await tokenService.getToken();

        // ✅ Poll for everyone — logged-out fans need following_live_events to
        //    refresh too. hasToken still reflects login state (it gates the
        //    participant-only UI), but the fetch + poll run either way.
        setHasToken(!!token);

        if (API_CONFIG.DEBUG) {
          console.log(token
            ? '📡 Home screen focused - Fetching data'
            : '📡 Home screen focused - Fetching follower data (no token)');
        }
        fetchHomeData();

        const interval = setInterval(() => {
          if (API_CONFIG.DEBUG) console.log('🔄 Polling home data');
          fetchHomeData();
        }, API_CONFIG.HOME_DATA_POLL_INTERVAL);

        return interval;
      };

      let intervalId: ReturnType<typeof setInterval> | null = null;
      // ✅ Unfocused before checkTokenAndPoll resolved (2026-11-26 audit): the
      // cleanup saw no id yet and the poll ran forever, one more per refocus.
      let unfocused = false;

      checkTokenAndPoll().then(interval => {
        if (unfocused) { clearInterval(interval); return; }
        intervalId = interval;
      });

      return () => {
        unfocused = true;
        if (intervalId) {
          clearInterval(intervalId);
          if (API_CONFIG.DEBUG) console.log('📴 Unfocused - Stopped polling');
        }
      };
    }, [fetchHomeData])
  );

  // ✅ Drain a PENDING FINISH — runs regardless of isGPSActive, on mount and on
  // every foreground. Covers the case where a background finish uploaded nothing
  // (app reopened mid-finish) or the session was torn down before the normal stop
  // path ran. Side-effect-free: uploads the log only, no toast / no GPS-state
  // changes. Deduped by LOG_UPLOADED_KEY. IDs come from PENDING_FINISH_KEY, which
  // survives teardown (unlike component state, empty on cold start).
  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const drainPendingFinish = async () => {
      // ✅ Never beside a running Stop (2026-11-26 review). A manual Stop marks
      // its log pending BEFORE its drain + upload (≤ 48 s); a foreground or a
      // remount in that window claimed LOG_UPLOADED here and uploaded with
      // mid-drain counts — and the two read-then-write claims could both upload
      // (duplicate oc_tracking_logs_app rows). The retry takes the same lock as
      // Stop (trackingLifecycle) for its whole read → claim → upload: no Stop,
      // no other retry (a second foreground, a second HomeScreen) runs beside it,
      // and a Start waits for it like for a Stop.
      // First: a log the server already has does not stay on the phone (cyber
      // audit 08.03) — also one an older app version left. One storage read.
      await clearUploadedTrackingLog();
      // Nothing pending (almost every open) → never take the lock at all.
      try { if (!(await AsyncStorage.getItem(PENDING_FINISH_KEY))) return; } catch { return; }
      // ✅ Never while a Start runs anywhere (2026-11-26 final check): between
      // the Start's wait and its engine start nothing is "tracking" yet, and the
      // retry's '1' landed after the Start cleared it — the new session's own
      // log was then skipped.
      if (trackingLifecycle.isStarting()) return;
      const release = trackingLifecycle.beginStop(undefined, 'logRetry');
      if (!release) return;
      try {
        const pendingStr = await AsyncStorage.getItem(PENDING_FINISH_KEY);
        if (!pendingStr || cancelled) return;
        // ✅ A session is live (2026-11-26 audit): the stored log is the LIVE
        // session's, not the ended one's — uploading it under the old ids set
        // logUploaded=1 and this session's own finish log was then skipped. A new
        // Start drops the pending key itself (startWatchingPosition).
        if (await isTracking()) return;

        // ✅ Recoverable claim (re-audit): '1' = uploaded; a fresh 'claim:' = an
        // upload still running elsewhere (leave the pending key, retry later); a
        // stale claim = an upload that died with the app — taken over.
        const uploadedState = await AsyncStorage.getItem(LOG_UPLOADED_KEY);
        if (uploadedState !== '1' && isLogUploadTaken(uploadedState)) {
          // ✅ Look again once that claim is stale (phone test 2026-12-28): Stop, app
          // closed during the upload, reopened within the minute and left open — the
          // Stop then reached the server only at the next foreground.
          // Once per screen: every foreground looks again anyway.
          if (!cancelled && !retryTimer) retryTimer = setTimeout(drainPendingFinish, LOG_CLAIM_STALE_MS + 1000);
          return;
        }
        const alreadyUploaded = uploadedState === '1';
        if (!alreadyUploaded) {
          let pid = '', eid = '';
          // Counts kept with the pending record by the Stop (re-audit): the live
          // counter is cleared at the end of a Stop, so it read 0 here.
          let keptSent: number | null = null, keptQueued: number | null = null;
          try {
            const p = JSON.parse(pendingStr);
            pid = p?.participantId ?? '';
            eid = p?.eventId ?? '';
            if (typeof p?.sent === 'number') keptSent = p.sent;
            if (typeof p?.queued === 'number') keptQueued = p.queued;
          } catch { /* malformed — nothing to upload */ }

          if (pid && eid) {
            const logs = await getFullTrackingLog();
            if (logs.length > 0) {
              const remaining = keptQueued ?? await locationQueueService.getQueueSize();
              const sentStr = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY);
              const finalStr = await AsyncStorage.getItem(FINAL_SENT_COUNT_KEY);
              const sent = keptSent ?? Math.max(sentStr ? (parseInt(sentStr) || 0) : 0, finalStr ? (parseInt(finalStr) || 0) : 0);
              // Re-checked right before the claim: a Start since the first check
              // means the stored log is the NEW session's.
              if (await isTracking() || trackingLifecycle.isStarting()) return;
              // CLAIM BEFORE UPLOADING — same rule as _uploadTrackingLogOnFinish.
              //
              // This effect runs on mount AND on every foreground transition, so
              // setting the flag after the upload left a multi-second window in
              // which a second foreground re-uploaded the identical payload. On
              // 2026-09-06 participant 1896 wrote 7 byte-identical 527 KB rows in
              // 2 seconds this way; 1775, 1860, 1703 and 1735 did the same.
              // It also ignored the return value, marking a FAILED upload as done.
              const myClaim = logClaimValue();
              await AsyncStorage.setItem(LOG_UPLOADED_KEY, myClaim);
              const uploaded = await locationService.saveStopLog(pid, eid, logs, sent, remaining);
              if (uploaded === false) {
                // Release the claim so a later foreground retries.
                try { await AsyncStorage.removeItem(LOG_UPLOADED_KEY); } catch { /* silent */ }
                return;
              }
              // ✅ A Start since the read dropped / replaced the pending key and
              // cleared logUploaded for ITS session: do not mark it uploaded and
              // do not touch the new key — just drop this upload's claim.
              if ((await AsyncStorage.getItem(PENDING_FINISH_KEY)) !== pendingStr) {
                if ((await AsyncStorage.getItem(LOG_UPLOADED_KEY)) === myClaim) await AsyncStorage.removeItem(LOG_UPLOADED_KEY);
                return;
              }
              await AsyncStorage.setItem(LOG_UPLOADED_KEY, '1');
            }
          }
        }

        if (!cancelled) {
          // Only clear PENDING_FINISH_KEY (our concern: the log upload).
          // Leave RACE_FINISHED_KEY for the 1s timer, which uses it to run
          // stopGPSTracking() for the UI/engine teardown when a session is still
          // active. Clearing it here would skip that teardown and leave the live
          // UI showing for a finished race.
          await AsyncStorage.removeItem(PENDING_FINISH_KEY);
          await clearUploadedTrackingLog();
        }
      } catch { /* silent — flag persists, a later foreground retries */ }
      finally { release(); }
    };

    drainPendingFinish();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') drainPendingFinish();
    });
    return () => { cancelled = true; if (retryTimer) clearTimeout(retryTimer); sub.remove(); };
  }, []);

  // ✅ Upload leftover fixes from ended sessions on mount and every foreground.
  // drainOrphans() is a no-op when there is nothing parked, checks the network
  // itself, and never touches the live session's own fixes.
  // ✅ Skipped while a session is live (L8, 2026-10-18 audit): drainOrphans'
  // contract is "only while NO session is live" — the server snaps each fix
  // against the participant's LATEST stored fix, so an old fix landing between
  // live ones mis-snaps. The Stop path and the next idle foreground run it.
  useEffect(() => {
    const drainIfIdle = async () => {
      try { if (await isTracking()) return; } catch { /* unreadable → behave as before (drain) */ }
      void locationService.drainOrphans();
    };
    void drainIfIdle();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void drainIfIdle();
    });
    return () => sub.remove();
  }, []);

  const PARTNER_LOGOS = [
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/fantomes-2.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/terhills.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/walking.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/soup.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/gtlc-1.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/orval.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/heuvelland.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/chouffe.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/castle-1.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/castle-1.png',
    'https://www-static.liviolive.com/wp-content/uploads/2026/05/ballon-1.png'

  ];

  // ==================== RENDER ====================

  if (loading) {
    return (
      <SafeAreaView style={commonStyles.container} edges={safeEdges}>
        <AppHeader title={t('common:band.home')} logoimg showLogo={true} />
        <View style={commonStyles.centerContainer}>
          <ActivityIndicator size="large" color={palette.navy} />
          <Text style={[commonStyles.loadingText, { marginTop: spacing.lg }]}>
            {t('home:status.loading')}
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  // ✅ Early tracking modal: the time to the gun measured when Start was
  // tapped (earlyMsLeft). Sub-hour starts are the common case, so minutes
  // matter ("0h" used to show for a runner 4 minutes from the gun).
  const hoursDisplay = formatTimeToStart(earlyMsLeft);

  // Location-permission popup: the Close button and Android back share this.
  const closeLocationPermissionModal = () => {
    // Backing out cancels the start — disarm, or a later
    // foreground would fire a start the runner declined.
    if (!permissionModalMidRace) {
      void analyticsService.logStartStep('permission_result', 'dismissed', raceReadyKey);
    }
    pendingStartRef.current = false;
    setShowLocationPermissionModal(false);
  };

  return (
    <SafeAreaView style={commonStyles.container} edges={isLandscape && !isGestureNav ? ['left', 'right'] : ['bottom']}>
      <AppHeader title={t('common:band.home')} logoimg showLogo={true} />

      {/* ✅ Start-time battery optimisation (Android) — see startGPSTracking */}
      {Platform.OS === 'android' && (
        <Modal supportedOrientations={MODAL_ORIENTATIONS}
          transparent
          visible={showBatteryStartModal}
          animationType="fade"
          statusBarTranslucent
          onRequestClose={handleBatteryStartCancel}
        >
          <View style={homeStyles.notifBackdrop}>
            <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]}>
              {/* ModalScroll: every notif card was ~500-540pt tall — in landscape and
                  on SE / larger text the icon went off the top and the buttons off the
                  bottom, unreachable. Tall cards now scroll (audit 2026-10-22). */}
              <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
              <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>
                <View style={[homeStyles.notifIconWrapper, compactPopups && homeStyles.hideCompact]}>
                  <Ionicons name="battery-charging" size={36} color={palette.navy} />
                </View>
                <Text style={homeStyles.notifTitle}>{t('home:battery.title')}</Text>
                <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>{t('home:battery.message')}</Text>
                <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
                  <TouchableOpacity
                    style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                    onPress={handleBatteryStartAllow}
                    activeOpacity={0.8}
                  >
                    <Text style={commonStyles.primaryButtonText}>{t('home:battery.allow')}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[commonStyles.secondaryButton, compactPopups && homeStyles.notifButtonCompact]}
                    onPress={handleBatteryStartAnyway}
                    activeOpacity={0.7}
                  >
                    <Text style={commonStyles.secondaryButtonText}>{t('home:battery.startAnyway')}</Text>
                  </TouchableOpacity>
                </View>
              </View>
              </ModalScroll>
            </View>
          </View>
        </Modal>
      )}

      {/* ✅ Start tracking confirmation */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        transparent
        visible={showStartConfirmModal}
        animationType="fade"
        statusBarTranslucent
        onRequestClose={handleStartConfirmNo}
      >
        <View style={homeStyles.notifBackdrop}>
          <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]}>
            <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
            <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>
              <View style={[homeStyles.notifIconWrapper, compactPopups && homeStyles.hideCompact]}>
                <Ionicons name="navigate-circle-outline" size={36} color={palette.navy} />
              </View>
              <Text style={homeStyles.notifTitle}>{t('home:startConfirm.title')}</Text>
              <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>{t('home:startConfirm.message')}</Text>
              {/* Android cannot start the location service once the app is in the
                  background: a phone pocketed within ~3 s of Start never tracks
                  until Livio is opened again (start_backgrounded). A runner does
                  not feel a notification mid-race, so say it before they start. */}
              <View style={[homeStyles.notifKeepOpenBox, compactPopups && homeStyles.notifKeepOpenCompact]}>
                <Text style={homeStyles.notifKeepOpenText}>{t('home:startConfirm.keepOpen')}</Text>
                {/* 2026-10-24: 5 silent starts — the phone killed Livio after Start.
                    iOS never relaunches an app swiped away from the switcher;
                    Android pauses it when battery use is restricted. */}
                <Text style={[homeStyles.notifKeepOpenText, { marginTop: spacing.sm }]}>
                  {t(Platform.OS === 'ios' ? 'home:startConfirm.dontCloseIos' : 'home:startConfirm.dontCloseAndroid')}
                </Text>
                {/* 2026-12-28 (Bastogne): 28 phones had no internet for 20 min or
                    more on a course that crosses the BE/LU border. */}
                <Text style={[homeStyles.notifKeepOpenText, { marginTop: spacing.sm }]}>
                  {t('home:startConfirm.mobileData')}
                </Text>
              </View>
              <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
                <TouchableOpacity
                  style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={handleStartConfirmYes}
                  activeOpacity={0.8}
                >
                  <Text style={commonStyles.primaryButtonText}>{t('home:startConfirm.yes')}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[commonStyles.secondaryButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={handleStartConfirmNo}
                  activeOpacity={0.7}
                >
                  <Text style={commonStyles.secondaryButtonText}>{t('home:startConfirm.no')}</Text>
                </TouchableOpacity>
              </View>
            </View>
            </ModalScroll>
          </View>
        </View>
      </Modal>

      {/* ✅ Stop tracking confirmation — before/after-gun copy. The safe choice
          (Keep tracking) is the primary button: a stop cannot be undone. */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        transparent
        visible={stopConfirmMode !== null}
        animationType="fade"
        statusBarTranslucent
        onRequestClose={handleStopConfirmNo}
      >
        <View style={homeStyles.notifBackdrop}>
          <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]}>
            <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
            <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>
              <View style={[homeStyles.notifIconWrapper, homeStyles.notifIconWrapperDanger, compactPopups && homeStyles.hideCompact]}>
                <Ionicons name="stop-circle-outline" size={36} color={palette.danger} />
              </View>
              <Text style={homeStyles.notifTitle}>
                {t(stopConfirmMode === 'after' ? 'home:alerts.stopAfterStartTitle' : 'home:alerts.stopBeforeStartTitle')}
              </Text>
              <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>
                {t(stopConfirmMode === 'after' ? 'home:alerts.stopAfterStartMessage' : 'home:alerts.stopBeforeStartMessage')}
              </Text>
              <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
                <TouchableOpacity
                  style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={handleStopConfirmNo}
                  activeOpacity={0.8}
                >
                  <Text style={commonStyles.primaryButtonText}>{t('home:alerts.keepTracking')}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[commonStyles.secondaryButton, homeStyles.notifDangerButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={handleStopConfirmYes}
                  activeOpacity={0.7}
                >
                  <Text style={[commonStyles.secondaryButtonText, homeStyles.notifDangerText]}>{t('home:alerts.stopAnyway')}</Text>
                </TouchableOpacity>
              </View>
            </View>
            </ModalScroll>
          </View>
        </View>
      </Modal>

      {/* ✅ Start failed — the error, one OK button */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        transparent
        visible={startErrorMessage !== null}
        animationType="fade"
        statusBarTranslucent
        onRequestClose={handleStartErrorClose}
      >
        <View style={homeStyles.notifBackdrop}>
          <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]}>
            <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
            <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>
              <View style={[homeStyles.notifIconWrapper, homeStyles.notifIconWrapperDanger, compactPopups && homeStyles.hideCompact]}>
                <Ionicons name="alert-circle-outline" size={36} color={palette.danger} />
              </View>
              <Text style={homeStyles.notifTitle}>{t('common:errors.generic')}</Text>
              <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>{startErrorMessage}</Text>
              <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
                <TouchableOpacity
                  style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={handleStartErrorClose}
                  activeOpacity={0.8}
                >
                  <Text style={commonStyles.primaryButtonText}>{t('common:ok')}</Text>
                </TouchableOpacity>
              </View>
            </View>
            </ModalScroll>
          </View>
        </View>
      </Modal>

      {/* ✅ Login rejected (401) — see handleUnauthorized. While tracking the
          session keeps running; this only asks for a new login. */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        transparent
        visible={loginPrompt !== null}
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setLoginPrompt(null)}
      >
        <View style={homeStyles.notifBackdrop}>
          <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]}>
            <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
            <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>
              <View style={[homeStyles.notifIconWrapper, compactPopups && homeStyles.hideCompact]}>
                <Ionicons name="log-in-outline" size={36} color={palette.navy} />
              </View>
              <Text style={homeStyles.notifTitle}>{t('home:auth.expiredTitle')}</Text>
              <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>
                {t(loginPrompt === 'tracking' ? 'home:auth.expiredTrackingBody' : 'home:auth.expiredBody')}
              </Text>
              <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
                <TouchableOpacity
                  style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={() => {
                    setLoginPrompt(null);
                    navigation.navigate('LoginScreen');
                  }}
                  activeOpacity={0.8}
                >
                  <Text style={commonStyles.primaryButtonText}>{t('home:auth.logIn')}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[commonStyles.secondaryButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={() => setLoginPrompt(null)}
                  activeOpacity={0.7}
                >
                  <Text style={commonStyles.secondaryButtonText}>{t('home:auth.later')}</Text>
                </TouchableOpacity>
              </View>
            </View>
            </ModalScroll>
          </View>
        </View>
      </Modal>

      {/* ✅ Manual override — start sending now, ignoring the race start time */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        transparent
        visible={showOverrideModal}
        animationType="fade"
        statusBarTranslucent
        onRequestClose={handleOverrideCancel}
      >
        <View style={homeStyles.notifBackdrop}>
          <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]}>
            <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
            <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>
              <View style={[homeStyles.notifIconWrapper, compactPopups && homeStyles.hideCompact]}>
                <Ionicons name="play-circle-outline" size={36} color={palette.navy} />
              </View>
              <Text style={homeStyles.notifTitle}>{t('home:alerts.overrideTitle')}</Text>
              <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>{t('home:alerts.overrideMessage')}</Text>
              <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
                <TouchableOpacity
                  style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={handleOverrideConfirm}
                  activeOpacity={0.8}
                >
                  <Text style={commonStyles.primaryButtonText}>{t('home:alerts.startNow')}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[commonStyles.secondaryButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={handleOverrideCancel}
                  activeOpacity={0.7}
                >
                  <Text style={commonStyles.secondaryButtonText}>{t('home:alerts.cancel')}</Text>
                </TouchableOpacity>
              </View>
            </View>
            </ModalScroll>
          </View>
        </View>
      </Modal>

      {/* ✅ Early tracking warning modal — shown when race is more than 24h away */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        transparent
        visible={showEarlyTrackingModal}
        animationType="fade"
        statusBarTranslucent
        onRequestClose={handleEarlyTrackingCancel}
      >
        <View style={homeStyles.notifBackdrop}>
          <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]}>
            <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
            <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>
              <View style={[homeStyles.notifIconWrapper, compactPopups && homeStyles.hideCompact]}>
                <Ionicons name="time-outline" size={36} color={palette.warning} />
              </View>
              <Text style={homeStyles.notifTitle}>{t('home:earlyTracking.title')}</Text>
              <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>
                {t('home:earlyTracking.message', { hours: hoursDisplay })}
              </Text>
              <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
                <TouchableOpacity
                  style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={handleEarlyTrackingConfirm}
                  activeOpacity={0.8}
                >
                  <Text style={commonStyles.primaryButtonText}>{t('home:earlyTracking.yes')}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[commonStyles.secondaryButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={handleEarlyTrackingCancel}
                  activeOpacity={0.7}
                >
                  <Text style={commonStyles.secondaryButtonText}>{t('home:earlyTracking.no')}</Text>
                </TouchableOpacity>
              </View>
            </View>
            </ModalScroll>
          </View>
        </View>
      </Modal>

      {/* ✅ Location-permission modal — blocks Start, and is also reachable by
          tapping the mid-race health banner. Same notif* skeleton as every
          other modal on this screen. */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        transparent
        visible={showLocationPermissionModal}
        animationType="fade"
        statusBarTranslucent
        // Android back = the Close button (audit 2026-10-22: there was no
        // onRequestClose, so back did nothing)
        onRequestClose={closeLocationPermissionModal}
      >
        <View style={homeStyles.notifBackdrop}>
          <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]}>
            <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
            <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>
              <View style={[homeStyles.notifIconWrapper, compactPopups && homeStyles.hideCompact]}>
                <Ionicons name="location-outline" size={36} color={palette.navy} />
              </View>
              <Text style={homeStyles.notifTitle}>
                {t(popupCopy.titleKey)}
              </Text>
              <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>
                {/* Three distinct problems, three distinct instructions: turn the
                    phone's Location on, grant the permission at all, or upgrade
                    While-Using to Always. Collapsing them tells most runners to
                    do the wrong thing. */}
                {/* Start flow vs mid-race vs "no GPS position": see locationPopupCopy. */}
                {t(popupCopy.bodyKey)}
              </Text>
              {/* Shown wherever the button cannot land on the exact page — which
                  on Android's permission route is still the case, since the one
                  intent that targets the Location page needs a Parcelable extra
                  JS cannot send. Android's location_off deep-link IS exact, so
                  that combination alone gets no extra line. */}
              {popupCopy.showSettingsSteps && (
                <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>
                  {permissionBlockReason === 'precise'
                    ? (Platform.OS === 'ios'
                        ? t('home:gpsHealth.stepsPreciseIos')
                        : t('home:gpsHealth.stepsPreciseAndroid'))
                    : Platform.OS === 'ios'
                    ? (permissionBlockReason === 'location_off'
                        ? t('home:gpsHealth.stepsLocationOffIos')
                        : t('home:gpsHealth.stepsIos'))
                    : permissionCanAskAgain
                      ? t('home:gpsHealth.stepsAndroid')
                      : t('home:gpsHealth.stepsAndroidSettings')}
                </Text>
              )}
              <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
                {popupCopy.showSettingsButton && (
                <TouchableOpacity
                  style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={() => {
                    setShowLocationPermissionModal(false);
                    // The runner is acting on the blocked start right now:
                    // restart its window (see PENDING_START_MAX_MS) — a slow
                    // trip through Settings must still finish the start.
                    if (pendingStartRef.current) pendingStartAtRef.current = Date.now();
                    void (async () => {
                      // Ask the OS FIRST. On Android 11+ a background-location
                      // request cannot be answered by a dialog, so the system
                      // itself opens Livio's Location permission page with
                      // "Allow all the time" — the page the old start-tracking
                      // flow landed on. A settings intent can never reach it
                      // (that needs a Parcelable extra JS cannot send), so this
                      // is the only route to it, and it can also return granted
                      // outright. Only once the OS refuses to ask again does a
                      // settings trip become the last resort.
                      // Precise location: no OS request can switch it on from
                      // here — straight to the app's permission page.
                      // Already asked from this popup and refused: Settings now.
                      if (permissionBlockReason !== 'location_off' && permissionBlockReason !== 'precise' && !osAskedFromPopupRef.current) {
                        try {
                          // Did the OS show anything? (see utils/permissionPrompt)
                          const promptWatch = watchForOsPrompt();
                          let osShowed = false;
                          inlineRequestAtRef.current = Date.now();
                          inlineRequestRef.current = true;
                          let perms;
                          try {
                            perms = await gpsService.requestPermissionsDetailed();
                          } finally {
                            inlineRequestRef.current = false;
                            osShowed = promptWatch.done();
                          }
                          setHasPermission(perms.foreground);
                          // Start-funnel step only when the popup came from Start
                          // (the mid-race banner reuses this popup).
                          if (!permissionModalMidRace) {
                            void analyticsService.logStartStep(
                              'permission_result',
                              perms.background ? 'granted' : (osShowed ? 'denied' : 'no_prompt'),
                              raceReadyKey,
                            );
                          }
                          if (perms.background) {
                            // Granted outright, without ever leaving the app —
                            // on Android 11+ the OS opens Livio's Location page
                            // itself. This used to `return` here, which left
                            // permission correct and the start abandoned: the
                            // runner had to tap START and confirm all over
                            // again. Finish what they already asked for.
                            // Clear the ref FIRST so the AppState resume below
                            // sees nothing pending and cannot start a second time.
                            // Close the popup too — nothing is blocked any more,
                            // and it must not sit over a running tracker.
                            setShowLocationPermissionModal(false);
                            if (pendingStartRef.current) {
                              pendingStartRef.current = false;
                              await doStartGPSTracking();
                            }
                            return;
                          }
                          // Whether the OS actually SHOWED anything is not in
                          // its answer: a silent auto-deny and a real refusal
                          // look identical, and canAskAgain stays true for both.
                          // Elapsed time separates them — a screen the runner
                          // read and dismissed cannot come back in a few ms.
                          // Without this the button silently did nothing.
                          if (osShowed) {
                            osAskedFromPopupRef.current = true;
                            // The runner answered "no". The return listener
                            // stays quiet during this request, so put the
                            // Start popup back here, with the current problem.
                            if (pendingStartRef.current) {
                              setPermissionBlockReason(!perms.foreground ? 'denied' : 'no_background_perm');
                              setPermissionCanAskAgain(perms.canAskAgain);
                              setPermissionModalMidRace(false);
                              setPermissionModalNoFix(false);
                              setShowLocationPermissionModal(true);
                            }
                            return;
                          }
                        } catch {
                          // fall through to settings
                        }
                      }
                      if (!permissionModalMidRace) {
                        void analyticsService.logStartStep('permission_result', 'sent_to_settings', raceReadyKey);
                      }
                      await openLocationSettingsFor(permissionBlockReason === 'precise' ? 'denied' : permissionBlockReason);
                    })();
                  }}
                  activeOpacity={0.8}
                >
                  <Text style={commonStyles.primaryButtonText}>{t('home:gpsHealth.openSettings')}</Text>
                </TouchableOpacity>
                )}
                {/* Precise location is advice: a runner who won't change it
                    still gets tracked (approximately) — never blocked. */}
                {permissionBlockReason === 'precise' && !permissionModalMidRace && (
                  <TouchableOpacity
                    style={[commonStyles.secondaryButton, compactPopups && homeStyles.notifButtonCompact]}
                    onPress={() => {
                      // A start is already running — ignore the tap (startingRef).
                      if (isStarting()) return;
                      void analyticsService.logStartStep('permission_result', 'start_approximate', raceReadyKey);
                      pendingStartRef.current = false;
                      setShowLocationPermissionModal(false);
                      allowApproximateRef.current = true;
                      void doStartGPSTracking();
                    }}
                    activeOpacity={0.7}
                  >
                    <Text style={commonStyles.secondaryButtonText}>{t('home:gpsHealth.startAnyway')}</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity
                  style={[commonStyles.secondaryButton, compactPopups && homeStyles.notifButtonCompact]}
                  onPress={closeLocationPermissionModal}
                  activeOpacity={0.7}
                >
                  <Text style={commonStyles.secondaryButtonText}>{t('common:buttons.close')}</Text>
                </TouchableOpacity>
              </View>
            </View>
            </ModalScroll>
          </View>
        </View>
      </Modal>

      {/* ✅ Power Saving Mode modal — blocks tracking when battery saver is ON */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        transparent
        visible={showPowerSavingModal}
        animationType="fade"
        statusBarTranslucent
        // Android back = Close / Got it (audit 2026-10-22: no onRequestClose before)
        onRequestClose={() => setShowPowerSavingModal(false)}
      >
        <View style={homeStyles.notifBackdrop}>
          <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]}>
            <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
            <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>

              {/* Icon */}
              <View style={[homeStyles.notifIconWrapper, compactPopups && homeStyles.hideCompact]}>
                <Ionicons name="battery-dead-outline" size={36} color={palette.danger} />
              </View>
              <Text style={homeStyles.notifTitle}>{t('home:powerSaving.title')}</Text>
              {/* Platform-specific on purpose. This previously read
                  t('home:powerSaving.message'), a key that exists in NO locale
                  file — all three define messageAndroid/messageIos — so the
                  modal rendered the literal string "home:powerSaving.message"
                  to users. iOS has no deep link to Low Power Mode, hence the
                  two different texts. */}
              <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>
                {Platform.OS === 'android'
                  ? t('home:powerSaving.messageAndroid')
                  : t('home:powerSaving.messageIos')}
              </Text>
              <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
                {Platform.OS === 'android' ? (
                  <>
                    <TouchableOpacity
                      style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                      onPress={openPowerSavingSettings}
                      activeOpacity={0.8}
                    >
                      <Text style={commonStyles.primaryButtonText}>{t('home:powerSaving.disable')}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[commonStyles.secondaryButton, compactPopups && homeStyles.notifButtonCompact]}
                      onPress={() => setShowPowerSavingModal(false)}
                      activeOpacity={0.7}
                    >
                      <Text style={commonStyles.secondaryButtonText}>{t('common:buttons.close')}</Text>
                    </TouchableOpacity>
                  </>
                ) : (
                  // iOS: no deep link to Low Power Mode exists, so a Settings button is
                  // pointless. Instruction text does the work; this only acknowledges.
                  <TouchableOpacity
                    style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                    onPress={() => setShowPowerSavingModal(false)}
                    activeOpacity={0.8}
                  >
                    <Text style={commonStyles.primaryButtonText}>{t('common:buttons.gotIt')}</Text>
                  </TouchableOpacity>
                )}
              </View>
            </View>
            </ModalScroll>
          </View>
        </View>
      </Modal>


      {/* ✅ Foreground notification popup */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        transparent
        visible={notificationPopup.visible}
        animationType="fade"
        statusBarTranslucent
        onRequestClose={closeNotificationPopup}
      >
        {/* Backdrop */}
        <View style={homeStyles.notifBackdrop}>
          <TouchableOpacity
            style={homeStyles.notifBackdrop}
            activeOpacity={1}
            onPress={closeNotificationPopup}
          />
        </View>

        {/* Card — box-none: this full-screen wrapper sat over the backdrop
            above and swallowed every tap outside the card (audit 2026-10-22). */}
        <View style={[homeStyles.notifWrapper, compactPopups && homeStyles.notifWrapperCompact]} pointerEvents="box-none">
          <ModalScroll style={[homeStyles.notifScroll, compactPopups && homeStyles.notifScrollCompact]} reserve={compactPopups ? 16 : 40}>
          <View style={[homeStyles.notifCard, compactPopups && homeStyles.notifCardCompact]}>
            {/* Close button */}
            <TouchableOpacity
              style={{ position: 'absolute', top: 16, right: 16, width: 32, height: 32, borderRadius: 16, backgroundColor: palette.fill, justifyContent: 'center', alignItems: 'center', zIndex: 10 }}
              onPress={closeNotificationPopup}
              activeOpacity={0.7}
            >
              <Ionicons name="close" size={20} color={palette.textMuted} />
            </TouchableOpacity>

            {/* Icon */}
            <View style={[homeStyles.notifIconWrapper, compactPopups && homeStyles.hideCompact]}>
              <Ionicons name="notifications" size={36} color={palette.navy} />
            </View>

            {/* Title */}
            <Text style={[homeStyles.notifTitle, compactPopups && homeStyles.notifTitleClearClose]}>{notificationPopup.title}</Text>

            {/* Body */}
            <Text style={[homeStyles.notifBody, compactPopups && homeStyles.notifBodyCompact]}>{notificationPopup.body}</Text>

            {/* Buttons */}
            <View style={[homeStyles.notifButtonContainer, compactPopups && homeStyles.notifButtonRowCompact]}>
              <TouchableOpacity
                style={[commonStyles.primaryButton, homeStyles.notifViewButton, compactPopups && homeStyles.notifButtonCompact]}
                onPress={() => {
                  closeNotificationPopup();
                  if (notificationPopup.data) navigateToResultDetails(notificationPopup.data);
                }}
                activeOpacity={0.8}
              >
                <Text style={commonStyles.primaryButtonText}>{t('common:buttons.view')}</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[commonStyles.secondaryButton, compactPopups && homeStyles.notifButtonCompact]}
                onPress={closeNotificationPopup}
                activeOpacity={0.7}
              >
                <Text style={commonStyles.secondaryButtonText}>{t('common:buttons.close')}</Text>
              </TouchableOpacity>
            </View>
          </View>
          </ModalScroll>
        </View>
      </Modal>

      <ScrollView
        style={homeStyles.scrollView}
        // sidePadding: hero, cards and buttons clear of the notch in landscape (audit 2026-10-22)
        contentContainerStyle={[homeStyles.scrollContent, sidePadding]}
        showsVerticalScrollIndicator={false}
        nestedScrollEnabled={true}
      >
        {/* Hero — the mark itself is in the header band above. */}
        <View style={homeStyles.cardscetion}>
          <Text style={homeStyles.title}>{t('home:hero.title')}</Text>
          <Text style={homeStyles.subtitle}>{t('home:hero.subtitle')}</Text>
        </View>


        {/* Main Content */}
        <View style={homeStyles.textContainer}>
          {/* ✅ Also rendered while tracking runs (M1, 2026-10-18 audit): home can
              flip show_start_track to 0 mid-race (e.g. the server counting an
              interim log as a stop), which hid Stop and the status panel while
              the engine kept going. In that "session-only" state home's race
              fields may be missing or belong to another race, so the card
              labels itself from the session and skips home's date. */}
          {homeData?.show_start_track === 1 || isGPSActive ? (
            <>
              <Text style={homeStyles.sectionLabel}>{t('home:sections.nextSession')}</Text>
              <View style={commonStyles.card}>
                {/* 01_Home.png: the event NAME leads the card, then a single
                    meta line carrying the date and the start time. The old
                    "Event name: x" / "Date: y" label prefixes are not in the
                    deck and pushed the values down to caption size. */}
                {/* No numberOfLines: 26pt cut long race names at 2 lines (audit 2026-10-22) */}
                <Text style={homeStyles.eventName}>
                  {(isGPSActive && sessionRaceName) || (homeData?.show_start_track === 1 ? homeData?.next_race_name : '') || ''}
                </Text>

                {/* Date / start time only while home offers this race: in the
                    session-only state (M1) home's fields may belong to another race. */}
                {homeData?.show_start_track === 1 && !!homeData?.next_race_date && (
                <View style={homeStyles.eventMetaRow}>
                  <Ionicons name="calendar-outline" size={16} color={palette.textMuted} />
                  <Text style={homeStyles.eventMetaText}>
                    {formatEventDate(homeData.next_race_date, monthsShort)}
                  </Text>
                  {!!homeData.next_race_time && (
                    <>
                      <Ionicons name="time-outline" size={16} color={palette.textMuted} />
                      <Text style={homeStyles.eventMetaText}>
                        {formatClockTime(homeData.next_race_time)}
                      </Text>
                    </>
                  )}
                </View>
                )}

                {/* Countdown BEFORE Start — it used to exist only once tracking
                    was running. Manual-start races have no fixed gun. */}
                {!isGPSActive && homeData?.manual_start !== 1 && (
                  <PreRaceCountdown startAtMs={raceStartMs} />
                )}

                {/* Each runner brings their own audience. Hidden until the
                    server sends this race's bib + distance. */}
                {/* Only while home offers this race: in the session-only state
                    (M1) homeData may be absent or describe another race. */}
                {homeData?.show_start_track === 1 && (
                  <ShareTrackingLink
                    productAppId={homeData.next_race_id}
                    povId={homeData.next_race_product_option_value_app_id}
                    bib={homeData.next_race_bib_number}
                    raceName={homeData.next_race_name}
                  />
                )}

                <View style={homeStyles.cardDivider} />
                {/* Manual Start Indicator */}
                {homeData?.manual_start === 1 && (
                  <View style={[homeStyles.trackingStatus, { backgroundColor: palette.warningBg }]}>
                    <Ionicons name="lock-open-outline" size={16} color={palette.warning} />
                    <View style={{ flex: 1 }}>
                      <Text style={[homeStyles.trackingStatusText, { color: palette.warning }]}>
                        {t('home:status.manualStartEnabled')}
                      </Text>
                      <Text style={[homeStyles.trackingCountText, { color: palette.warning }]}>
                        {t('home:status.manualStartDescription')}
                      </Text>
                    </View>
                  </View>
                )}
                {/* ✅ Tracking status — PRODUCTION visible (not DEBUG-gated).
                    A runner who starts before race time sees GPS active but no
                    data is sent until the start time passes. Without this they
                    assume it's broken (it isn't) and stop it — exactly the
                    missed-start incident. Show a clear pre-race / sending state. */}
                {isGPSActive && (
                  <>
                    {/* Session clock — 02_Home-Tracking-Active.png */}
                    <View style={homeStyles.activeCard}>
                      <View style={homeStyles.activeStatusRow}>
                        <View style={homeStyles.activeDot} />
                        <Text style={homeStyles.activeStatusText}>
                          {isSendingData
                            ? t('home:active.trackingActive')
                            : t('home:status.gpsActive')}
                        </Text>
                      </View>

                      {/* One line, shrinks: wrapped mid-number at 320 with larger text (audit 2026-10-22) */}
                      <Text style={homeStyles.activeClock} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>{elapsedLabel}</Text>

                      {/* The RUNNING session's race (M1): home may show another one mid-session. */}
                      {!!(sessionRaceName || homeData?.next_race_name) && (
                        // No numberOfLines: long race names were cut (audit 2026-10-22)
                        <Text style={homeStyles.activeEvent}>
                          {sessionRaceName || homeData?.next_race_name}
                        </Text>
                      )}

                      {!isSendingData && timeUntilRace && (
                        <Text style={homeStyles.activeEvent}>
                          {homeData?.manual_start === 1
                            ? t('home:status.manualStartReady')
                            : t('home:status.raceStartsIn', { time: timeUntilRace })}
                        </Text>
                      )}
                    </View>

                    {/* Distance covered and whether everything reached the server */}
                    <View style={homeStyles.statCard}>
                      <Text style={homeStyles.sectionLabel}>{t('home:active.distance')}</Text>
                      {/* One line, shrinks: wrapped mid-number at 320 with larger text (audit 2026-10-22) */}
                      <Text style={homeStyles.statValue} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
                        {sessionStats.distanceKm != null
                          ? `${formatSessionKm(sessionStats.distanceKm)} ${t('units.km', 'km')}`
                          : '—'}
                      </Text>

                      <View style={homeStyles.sendRow}>
                        <Ionicons
                          name={queuedCount > 0 ? 'time-outline' : 'checkmark-circle'}
                          size={16}
                          color={queuedCount > 0 ? palette.warning : palette.lime}
                        />
                        <Text style={homeStyles.sendText}>
                          {queuedCount > 0
                            ? t('home:active.queued', { count: queuedCount, ago: lastSentLabel })
                            : t('home:active.allSent', { ago: lastSentLabel })}
                        </Text>
                      </View>
                    </View>

                    <Text style={homeStyles.keepOpenNote}>{t('home:active.keepOpen')}</Text>

                    {/* The raw readouts stay, but only where they are useful:
                        support and dev builds. They are diagnostics, not UI. */}
                    {(API_CONFIG.DEBUG || __DEV__) && (
                      <View style={homeStyles.trackingStatus}>
                        <Text style={homeStyles.trackingStatusIcon}>{isSendingData ? '🟢' : '🟡'}</Text>
                        <View style={{ flex: 1 }}>
                          {currentLocation && (
                            <Text style={homeStyles.trackingLocationText}>
                              {currentLocation.lat.toFixed(6)}, {currentLocation.lon.toFixed(6)}
                            </Text>
                          )}
                          <Text style={homeStyles.trackingCountText}>
                            {t('home:status.sent')}: {locationUpdateCount} | {t('home:status.queued')}:{' '}
                            {queuedCount}
                          </Text>
                          <Text style={homeStyles.trackingCountText}>
                            {t('home:status.interval')}: {sendingInterval}s
                          </Text>
                        </View>
                      </View>
                    )}
                  </>
                )}

                {/* ✅ Tracking log panel — DEBUG only */}
                {API_CONFIG.DEBUG && isGPSActive && trackingLogs.length > 0 && (
                  <ScrollView
                    style={{
                      maxHeight: 200,
                      backgroundColor: palette.ink,
                      borderRadius: 10,
                      padding: 8,
                      marginBottom: spacing.md,
                    }}
                    showsVerticalScrollIndicator={true}
                    persistentScrollbar={true}
                    nestedScrollEnabled={true}
                  >
                    {trackingLogs.map((entry, origIdx) => ({ entry, origIdx }))
                      .reverse()
                      .map(({ entry, origIdx }) => {
                      const time = new Date(entry.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                      return (
                        <Text
                          key={`${entry.ts}-${origIdx}`}
                          style={{ fontFamily: 'monospace', fontSize: 11, color: palette.border, marginBottom: 2 }}
                        >
                          {time} {entry.icon} {entry.msg}
                        </Text>
                      );
                    })}
                  </ScrollView>
                )}

                <Text style={homeStyles.eventDescription}>{t('home:Event.description')}</Text>
                {/* GPS-HEALTH WARNING BANNER.
                    Seven sessions on 2026-08-23 showed "GPS Active" for hours
                    while recording nothing, and none of them recovered. This is
                    the runner-facing signal for that. Clears itself as soon as a
                    valid fix arrives (see _clearGpsFault in gpsService).
                    Uses permissionWarning/permissionWarningText from
                    home.styles.ts — written long ago for exactly this and never
                    wired up until now. */}
                {isGPSActive && gpsHealth !== '' && (
                  <TouchableOpacity
                    style={homeStyles.permissionWarning}
                    onPress={() => {
                      // The banner fires for every gpsHealth value, so without
                      // this the modal kept whatever reason Start last set — a
                      // provider_off banner showed "permission denied" copy and
                      // opened the wrong page. no_fix maps to location_off: the
                      // useful action for "no position" is the same settings page.
                      setPermissionBlockReason(
                        gpsHealth === 'no_background_perm' ? 'no_background_perm' : 'location_off'
                      );
                      setPermissionModalMidRace(true);
                      setPermissionModalNoFix(gpsHealth === 'no_fix');
                      osAskedFromPopupRef.current = false;
                      void gpsService.getPermissionState()
                        .then((ps) => setPermissionCanAskAgain(ps.canAskAgain))
                        .catch(() => setPermissionCanAskAgain(false));
                      setShowLocationPermissionModal(true);
                    }}
                    activeOpacity={0.8}
                  >
                    <Text style={homeStyles.permissionWarningText}>
                      {gpsHealth === 'no_background_perm'
                        ? t('home:gpsHealth.bannerNoBackground')
                        : gpsHealth === 'provider_off'
                          ? t('home:gpsHealth.bannerProviderOff')
                          : t('home:gpsHealth.bannerNoFix')}
                    </Text>
                  </TouchableOpacity>
                )}

                {/* Tracking Button.
                    onPress is wrapped rather than given stopGPSTracking directly:
                    onPress supplies a GestureResponderEvent, and that function's
                    first argument is now an options object. Calling it with no
                    args keeps the manual-stop path explicit. */}
                <TouchableOpacity
                  style={[
                    // ✅ "Stopping…" keeps the Stop look (UI check 2026-11-26): the
                    // teardown sets isGPSActive false at once, so for the whole
                    // drain / log upload the label sat on the navy START button.
                    // Dimmed while it runs; a tap then gets the "still stopping"
                    // toast from confirmStartTracking (trackingLifecycle lock).
                    isGPSActive || isStopping ? homeStyles.stopButton : homeStyles.button,
                    // Equal space above and below: the button had a bottom
                    // margin only, so it sat flush against the tracking
                    // description above it.
                    { width: '100%', marginTop: spacing.md, marginBottom: spacing.md },
                    // Greyed only when it cannot be pressed: while tracking it is
                    // Stop, which works even if home no longer carries the ids (M1).
                    !isStopping && !isGPSActive && (!participantId || !eventId) && {
                      backgroundColor: palette.placeholder,
                      opacity: 0.6,
                    },
                    isStopping && { opacity: 0.6 },
                  ]}
                  onPress={isGPSActive ? confirmStopTracking : confirmStartTracking}
                  disabled={!isGPSActive && (!participantId || !eventId)}
                  accessibilityRole="button"
                  accessibilityState={{ busy: isStopping }}
                >
                  <Text style={isGPSActive || isStopping ? homeStyles.stopButtonText : homeStyles.buttonText}>
                    {isStopping
                      ? t('home:tracking.stopping')
                      : isGPSActive
                      ? t('home:Event.button')
                      : !participantId || !eventId
                        ? t('home:status.waitingForData')
                        : t('home:Event.buttonText')}
                  </Text>
                </TouchableOpacity>
              </View>
              {/* Ready to race? — days ahead, not at the start line. */}
              {!isGPSActive && (
                <ReadinessCard
                  raceName={homeData?.next_race_name}
                  raceKey={raceReadyKey}
                  onOpenPowerSaving={openPowerSavingSettings}
                />
              )}

              {/* ✅ Queue retry button — shown after tracking stops if locations remain queued */}
              {!isGPSActive && queuedCount > 0 && participantId && eventId && (
                <TouchableOpacity
                  style={[
                    homeStyles.button,
                    { width: '100%', marginBottom: spacing.md, backgroundColor: palette.warning },
                  ]}
                  onPress={async () => {
                    try {
                      const sentCount = await locationService.processQueue(participantId, eventId);
                      const remaining = await locationQueueService.getQueueSize();
                      setQueuedCount(remaining);
                      if (sentCount > 0) {
                        // processQueue() already bumped the counter as it drained —
                        // READ the live total for the toast, don't add sentCount again.
                        let totalSent = sentCount;
                        try {
                          const liveStr = await AsyncStorage.getItem(BACKGROUND_SENT_COUNT_KEY);
                          if (liveStr !== null) totalSent = parseInt(liveStr) || sentCount;
                        } catch { /* silent */ }
                        toastSuccess(
                          t('home:tracking.queueProcessed'),
                          t('home:tracking.queuedSent', { count: totalSent })
                        );
                      } else {
                        toastError(t('common:errors.generic'), t('home:tracking.queueRetryFailed'));
                      }
                    } catch { /* silent */ }
                  }}
                  activeOpacity={0.8}
                >
                  <Text style={homeStyles.buttonText}>
                    {t('home:tracking.retryQueue', { count: queuedCount })}
                  </Text>
                </TouchableOpacity>
              )}

              {/* Manual Override (DEBUG only) */}
              {/*API_CONFIG.DEBUG &&
                isGPSActive &&
                !isSendingData &&
                homeData?.manual_start !== 1 && (
                  <TouchableOpacity
                    style={[
                      homeStyles.button,
                      {
                        width: '100%',
                        backgroundColor: palette.warning,
                        marginBottom: spacing.xl,
                      },
                    ]}
                    onPress={manualStartSending}
                  >
                    <Text style={homeStyles.buttonText}>
                      {t('home:alerts.startNow')} (OVERRIDE)
                    </Text>
                  </TouchableOpacity>
                )*/}
            </>

          ) : (
            <>
              {/* No upcoming race: the "following live" section further down
                  keeps its place under the hero. */}
              {/*homeData?.following_live_events && homeData.following_live_events.length > 0 && (
                <FollowingLiveEventsSection
                  events={homeData.following_live_events}
                  serverDatetime={homeData.server_datetime!}
                  onRoutePress={(event) => {
                    navigation.navigate('LiveTracking', {
                      product_app_id: event.product_app_id,
                      product_option_value_app_id: event.product_option_value_app_id,
                      event_name: event.event_name,
                      sourceScreen: 'HomeScreen',
                      sectionType: 'follower',
                      sourceTab: 'live',
                      event_source: event.event_source,
                    });
                  }}
                />
              )*/}
            </>
          )}

          {homeData?.following_live_events && homeData.following_live_events.length > 0 && (
            <FollowingLiveEventsSection
              events={homeData.following_live_events}
              onRoutePress={(event) => {


                if (event.event_source == "custom") {
                  navigation.navigate('LiveTracking', {
                    product_app_id: event.product_app_id,
                    product_option_value_app_id: event.product_option_value_app_id,
                    event_name: event.event_name,
                    sourceScreen: 'HomeScreen',
                    sectionType: 'follower',
                    sourceTab: 'live',
                    event_source: event.event_source,
                  });
                } else {
                  navigation.navigate('FollowDetails', {
                    product_app_id: event.product_app_id,
                    event_image: event.event_image ?? '',
                    event_name: event.event_name,
                    sourceTab: 'live',
                  });
                }
              }}
            />
          )}

          {/* ✅ The "Upcoming events" row (IdleHome) was removed (client,
              2026-12-06): Home shows no event list; events are found through
              the "I am a participant" / "I am a fan" buttons below. */}
        </View>
        {/* Bottom Buttons */}
        <View style={homeStyles.buttonContainer}>
          <TouchableOpacity
            style={homeStyles.button}
            onPress={ async ()  => {
               await analyticsService.logInteraction(ANALYTICS_SCREENS.HOME, ANALYTICS_BUTTONS.PARTICIPANT_MODE); 
              navigation.navigate('ParticipantScreen')}}
          >
            <Text style={homeStyles.buttonText}>{t('home:button.Participant')}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={homeStyles.button}
            onPress={handleFanPress}
          >
            <Text style={homeStyles.buttonText}>{t('home:button.Fan')}</Text>
          </TouchableOpacity>
        </View>
        {/* <View style={homeStyles.logosSection}>
          <View style={homeStyles.logosContainer}>
            <Text style={homeStyles.logosTitle}>{t('home:Logotagline')}</Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={homeStyles.logosRow}
              decelerationRate="fast"
              snapToInterval={110}   // ← logoBox width + gap, snaps per logo
              snapToAlignment="start"
            >
              {PARTNER_LOGOS.map((uri, index) => (
                <View key={index} style={homeStyles.logoBox}>
                  <Image
                    source={{ uri }}
                    cachePolicy="memory-disk"
                    style={homeStyles.partnerLogo}
                    contentFit="contain"
                  />
                </View>
              ))}
            </ScrollView>
          </View>
        </View> */}
      </ScrollView>
      <FanEmailModal
        visible={showFanEmailModal}
        onSave={async (email) => {
          if (API_CONFIG.DEBUG) console.log('📧 email saved:', email);
          await fanEmailStorage.markPrompted();
          setShowFanEmailModal(false);
          navigation.navigate('FanScreen');
        }}
        onSkip={async () => {
          await fanEmailStorage.markPrompted();
          setShowFanEmailModal(false);
          navigation.navigate('FanScreen');
        }}
      />
    </SafeAreaView>
  );
};

export default HomeScreen;