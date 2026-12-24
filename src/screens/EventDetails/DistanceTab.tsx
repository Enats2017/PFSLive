import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  FlatList,
  ActivityIndicator,
  StatusBar,
  Linking,
  useWindowDimensions,
  AppState,
} from 'react-native';
import { Image } from 'expo-image';
import { useFocusEffect } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { commonStyles, spacing, space, palette, fonts } from '../../styles/common.styles';
import { detailsStyles } from '../../styles/details.styles';
import { eventDetailService, Distance } from '../../services/eventDetailService';
import { raceReadyService } from '../../services/raceReadyService';
import RegistrationModal from '../../components/RegistrationModal';
/* included = 1 with entitled = 0 is "this race includes tracking, but we
   cannot find YOUR entry" - a different message from the membership one.
   Pure and tested: npm run test:free-tracking-status. */
import { freeTrackingModalStatus } from './freeTrackingStatus';
import ConfirmRaceResultModal from './ConfirmRaceResultModal';
import SuccessCelebrationModal from '../../components/SuccessCelebrationModal';
import UndoConfirmModal from '../../components/UndoConfirmModal';
import ErrorModal from '../../components/ErrorModal';
import useRegistrationHandler from '../../services/useRegistrationHandler';
import { useNavigation } from '@react-navigation/native';
import { API_CONFIG } from '../../constants/config';
import { toastSuccess } from '../../../utils/toast';
import ErrorScreen from '../../components/ErrorScreen';
import { useScreenError } from '../../hooks/useApiError';
import { AppHeader } from '../../components/common/AppHeader';
import CountdownBadge from '../../components/CountdownBadge';
import { Ionicons, Feather, MaterialCommunityIcons, AntDesign } from '@expo/vector-icons';
import { formatClockTime } from '../../utils/timeFormat';
import { formatEventDate } from '../../utils/dateFormatter';
import { distanceButtonsBelow, detailsHeaderImageLandscape, detailsHeaderImageFit } from '../../utils/screenFit';
import useGpxDownload, { canShowGpxButton } from '../../hooks/useGpxDownload';
import { canShowConnectButton } from './distanceConnect';
import { analyticsService } from '../../services/analyticsService';
import { ANALYTICS_SCREENS, ANALYTICS_BUTTONS, ANALYTICS_PARAMS } from '../../constants/analyticsScreens';
import { clearPendingRegistration } from '../../hooks/usePendingRegistration';
import { webUrlToOpen } from '../../utils/safeUrl';


interface DistanceTabProps {
  product_app_id: string | number;
  event_name: string;
  event_image?: string | null;
  auto_register_id?: number | null;
  /** Highlight + scroll to this distance; never registers. See navigation types. */
  preselect_pov_id?: number | null;
  /**
   * ✅ Set (to a new value) by a link that must show fresh data, e.g.
   * livio://registration-confirmed (app re-audit 2026-11-26, RN2). Each new
   * value refetches past the 30 s per-customer event cache.
   */
  refresh_nonce?: number | null;
  onRefresh?: () => void;
  onResultsAvailability?: (show: boolean) => void;
  onRaceDateAvailable?: (date: string | null) => void; 
}

const DistanceTab = ({
  product_app_id,
  event_name,
  event_image,
  auto_register_id,
  preselect_pov_id,
  refresh_nonce,
  onRefresh,
  onResultsAvailability,
  onRaceDateAvailable,
}: DistanceTabProps) => {
  const { t } = useTranslation(['details', 'result']);
  const navigation = useNavigation<any>();
  const [distances, setDistances] = useState<Distance[]>([]);
  const [loading, setLoading] = useState(true);
  const [serverTime, setServerTime] = useState<string>('');
  const [successVisible, setSuccessVisible] = useState(false);
  const [undoModalVisible, setUndoModalVisible] = useState(false);
  const [selectedUndoItem, setSelectedUndoItem] = useState<Distance | null>(null);
  const [pendingRefresh, setPendingRefresh] = useState(false);
  const { downloadGpx, downloadingId } = useGpxDownload();
  const [imageLoading, setImageLoading] = useState(true);
  // The event image is not always passed in the route params - the pencil on
  // Your Events navigates from `AthleteEvent`, which has no image field at all.
  // event_detail_api.php returns one, so fall back to that instead of showing a
  // headerless card. Any caller that can pass an image still wins.
  const [fetchedImage, setFetchedImage] = useState<string | null>(null);
  const [showResults, setShowResults] = useState(false);
  const [showResultsStats, setShowResultsStats] = useState(false);
  const [rrUrl, setRrUrl] = useState<string>('');
  // Organiser's per-event Download GPX switch. Undefined on an older payload
  // means on — the column defaults to 1 for every existing event.
  const [showGpx, setShowGpx] = useState<boolean>(true);
  const [eventRegisterUrl, setEventRegisterUrl] = useState<string>('');





  const { error, hasError, handleApiError, clearError } = useScreenError();

  const fetchDistances = useCallback(
    // ✅ `silent` (audit 2026-11-26, M3): a refresh that keeps the list on
    // screen - no spinner (which unmounts the open popups) and no error screen
    // over a list that is still valid. Used on return to the foreground.
    async (bustCache: boolean = false, silent: boolean = false) => {
      try {
        if (!silent) {
          setLoading(true);
          clearError();
        }

        if (API_CONFIG.DEBUG) {
          console.log('📡 Fetching distances for product:', product_app_id, { bustCache });
        }

        const result = await eventDetailService.getEventDetails(product_app_id, bustCache);

        setDistances(result.distances);
        setServerTime(result.server_datetime);

        setRrUrl(result.event?.rr_url ?? '');
        setFetchedImage(result.event?.image?.trim() ? result.event.image : null);
        setShowGpx(result.event?.show_gpx !== 0);
      setEventRegisterUrl(result.event?.event_register_url ?? '');

        // Results button/tab only when RR results are published (status 1) AND a URL exists.
        const canShowResults =
          result.event?.show_results === 1;
        
        setShowResults(canShowResults);
        onResultsAvailability?.(canShowResults);
        onRaceDateAvailable?.(result.event?.product_race_date ?? null);

        const canShowResultsStats =
          result.event?.show_results === 1;
        setShowResultsStats(canShowResultsStats);

        if (API_CONFIG.DEBUG) {
          console.log('✅ Distances loaded:', result.distances.length);
        }
      } catch (err: any) {
        if (API_CONFIG.DEBUG) {
          console.error('❌ Error fetching distances:', err);
        }
        if (!silent) handleApiError(err);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [product_app_id, t]
  );

  // ✅ OPTIMISTICALLY UPDATE DISTANCE STATUS
  const updateDistanceStatus = useCallback(
    (
      product_option_value_app_id: number,
      newStatus: Distance['registration_status'],
      participant_app_id?: number
    ) => {
      setDistances((prev) =>
        prev.map((d) =>
          d.product_option_value_app_id === product_option_value_app_id
            ? {
              ...d,
              registration_status: newStatus,
              participant_app_id: participant_app_id ?? d.participant_app_id,
            }
            : d
        )
      );

      if (API_CONFIG.DEBUG) {
        console.log('🔄 Optimistically updated distance status:', {
          product_option_value_app_id,
          newStatus,
        });
      }
    },
    []
  );

  // Set on a successful connect, consumed when the celebration closes — that
  // is when the Get race-ready flow opens (raceReadyService).
  const justConnectedRef = useRef(false);

  // ✅ SUCCESS CALLBACK
  const handleSuccess = useCallback(
    async (product_option_value_app_id: number, participant_app_id?: number) => {
      if (API_CONFIG.DEBUG) {
        console.log('🎉 Registration successful');
      }

      updateDistanceStatus(product_option_value_app_id, 'registered', participant_app_id);
      setSuccessVisible(true);
      setPendingRefresh(true);
      justConnectedRef.current = true;
    },
    [updateDistanceStatus]
  );

  // ✅ DELETE SUCCESS CALLBACK WITH TOAST
  const handleDeleteSuccess = useCallback(
    async (product_option_value_app_id: number) => {
      if (API_CONFIG.DEBUG) {
        console.log('✅ Unregister successful');
      }

      updateDistanceStatus(product_option_value_app_id, 'available');

      toastSuccess(
        t('details:unregister.successTitle'),
        t('details:unregister.successMessage')
      );

      setPendingRefresh(true);

      // ✅ Refetch only - no onRefresh() (audit L6). onRefresh bumps the parent's
      // key and REMOUNTS this tab: a Connect started on another distance in
      // these 500 ms lost its popup, confirm sheet and celebration.
      setTimeout(() => {
        fetchDistances(true);
        setPendingRefresh(false);
      }, 500);
    },
    [updateDistanceStatus, t, fetchDistances]
  );

  // ✅ HANDLE SUCCESS MODAL CLOSE
  const handleSuccessModalClose = useCallback(() => {
    setSuccessVisible(false);

    // The runner just connected — days before the race, relaxed: the moment
    // to sort out permissions, not the start line. Opens only if something
    // is actually missing, once per race.
    if (justConnectedRef.current) {
      justConnectedRef.current = false;
      setTimeout(() => {
        void raceReadyService.maybeOpen({
          raceKey: product_app_id,
          raceName: event_name,
          source: 'connect',
          onlyFromRoute: 'EventDetails',
        });
      }, 400);
    }

    if (pendingRefresh) {
      if (API_CONFIG.DEBUG) {
        console.log('🔄 Refreshing after modal close');
      }

      // ✅ Refetch only, no remount via onRefresh (audit L6, see handleDeleteSuccess).
      setTimeout(() => {
        fetchDistances(true);
        setPendingRefresh(false);
      }, 300);
    }
  }, [pendingRefresh, fetchDistances, product_app_id, event_name]);

  const {
    modalVisible,
    selectedItem,
    handleModalClose,
    confirmModalVisible,
    confirmData,
    confirmItem,
    handleConfirmModalClose,
    handleConfirmRegister,
    registerLoading,
    errorModalVisible,
    errorTitleKey,
    errorMessageKey,
    handleErrorModalClose,
    handleErrorRetry,
    handleRegister,
    handleDelete,
    liveTrackingModalVisible,
    liveTrackingItem,
    handleConnectClick,
    handleLiveTrackingConfirm,
    handleLiveTrackingClose,
    registeringItemId,
  } = useRegistrationHandler(
    product_app_id,
    event_name,
    () => fetchDistances(true),
    handleSuccess,
    handleDeleteSuccess
  );

  // ✅ Coming BACK to this screen refetches past the cache (app re-audit
  // 2026-11-26, RN2). The first focus may use the 30 s per-customer cache; a
  // later one follows something that may have changed the registration
  // (ParticipantResult, a confirmation link opened while another screen was
  // on top) and showed the cached Connect button.
  //
  // ✅ Silent on a return (re-audit 2026-11-26, RE): the list is already on
  // screen, so no full-screen spinner over it each time the runner comes back.
  // Only the very first load shows the spinner.
  const focusedBeforeRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      const returning = focusedBeforeRef.current;
      fetchDistances(returning || !!refresh_nonce, returning);
      focusedBeforeRef.current = true;
    }, [fetchDistances])
  );

  // ✅ A new refresh_nonce while mounted (the link landed on this screen): refetch.
  const lastNonceRef = useRef(refresh_nonce ?? null);
  useEffect(() => {
    if (!refresh_nonce || refresh_nonce === lastNonceRef.current) return;
    lastNonceRef.current = refresh_nonce;
    void fetchDistances(true, true);
  }, [refresh_nonce, fetchDistances]);

  // ✅ Back in the foreground while this screen is showing: refetch past the
  // cache (audit 2026-11-26, M3). The e-mailed confirmation link registers in
  // the BROWSER and returns via livio://registration-confirmed to this same,
  // still-focused screen - focus does not change, so the card kept its Connect
  // button, and a tap on it answered "You're already registered!". Silent, so
  // a popup that is open stays open.
  useFocusEffect(
    useCallback(() => {
      const sub = AppState.addEventListener('change', (state) => {
        if (state === 'active') void fetchDistances(true, true);
      });
      return () => sub.remove();
    }, [fetchDistances])
  );

  // ✅ PRESELECT (deep link) — scroll to the distance once, never register.
  const listRef = useRef<FlatList<Distance>>(null);
  // Card: margin space.xl + padding space.lg each side.
  const { width: windowWidth, height: windowHeight, fontScale } = useWindowDimensions();
  const buttonsBelow = distanceButtonsBelow(windowWidth - 2 * space.xl - 2 * space.lg, fontScale);
  // ✅ Header image capped in landscape (layout audit 2026-10-22): full width
  // at 612:428 it was ~590pt tall there - more than the whole screen - and the
  // distances started a full screen down. Portrait is unchanged.
  const headerLandscape = windowWidth > windowHeight;
  const headerImageHeight = detailsHeaderImageLandscape(windowHeight);
  const preselectDoneRef = useRef(false);
  // onScrollToIndexFailed retries the real index ONCE per preselect scroll
  // (a retry that fails again must not loop).
  const scrollRetriedRef = useRef(false);
  const distancesRef = useRef<Distance[]>(distances);
  distancesRef.current = distances;
  // A second link to this (still mounted) screen with ANOTHER distance must
  // preselect again — the done-flag belonged to the previous one.
  useEffect(() => { preselectDoneRef.current = false; }, [preselect_pov_id]);
  useEffect(() => {
    if (!preselect_pov_id || preselectDoneRef.current || loading || distances.length === 0) return;
    // Number(): the API may send the id as a string.
    const index = distances.findIndex((d) => Number(d.product_option_value_app_id) === preselect_pov_id);
    preselectDoneRef.current = true;
    if (index < 0) return;
    setTimeout(() => {
      // Re-check: a focus refetch may have changed the list in the 300 ms.
      const now = distancesRef.current.findIndex((d) => Number(d.product_option_value_app_id) === preselect_pov_id);
      if (now < 0) return;
      try {
        scrollRetriedRef.current = false;
        listRef.current?.scrollToIndex({ index: now, animated: true, viewPosition: 0.2 });
      } catch { /* out of range — the highlight alone is enough */ }
    }, 300);
  }, [preselect_pov_id, distances, loading]);

  // ✅ AUTO-REGISTER LOGIC
  useEffect(() => {
    if (!auto_register_id || distances.length === 0 || loading) return;

    if (API_CONFIG.DEBUG) {
      console.log('🔍 Looking for auto-register distance:', auto_register_id);
    }

    const distanceItem = distances.find(
      (d) => d.product_option_value_app_id === auto_register_id
    );

    // ✅ The pending Connect is consumed HERE, once the list is in (audit L4) -
    // handleAfterAuth no longer clears it before this screen could use it.
    void clearPendingRegistration();

    if (!distanceItem) {
      if (API_CONFIG.DEBUG) {
        console.log('⚠️ Auto-register distance not found');
      }
      navigation.setParams({ auto_register_id: null });
      return;
    }

    if (API_CONFIG.DEBUG) {
      console.log('✅ Auto-registering for:', distanceItem.distance_name);
    }

    navigation.setParams({ auto_register_id: null });
    // ✅ Through handleConnectClick, not handleRegister (audit H2): a Connect
    // tapped while logged out never showed the connect_confirm popup (a guest
    // payload has no registration_status), and after the login this went
    // straight to the API - on an event without Race Result that registered
    // and spent a session with no "this uses a session" question. An
    // 'available' distance now asks first, exactly like a tap.
    handleConnectClick(distanceItem);
  }, [auto_register_id, distances, loading, handleConnectClick, navigation]);

  // ✅ GPX CLICK HANDLER — check registration first
    const handleGpxClick = useCallback(
      (item: Distance) => {
        //if (item.registration_status === 'registered') {
          downloadGpx(item);
        //} else {
        //  setGpxRestrictedItem(item);
        //  setGpxRestrictedVisible(true);
        //}
      },
      [downloadGpx]
    );

    const handleDownloadGpx = useCallback(
      (item: Distance) => {
        // No rr_url gate: that is the Race Result results feed, not a statement
        // about whether a route file exists. canShowGpxButton already requires
        // gpx_url, so by the time this runs there is a file to fetch.
        downloadGpx(item);
        analyticsService.logInteraction(
          ANALYTICS_SCREENS.EVENT_DETAILS,
          ANALYTICS_BUTTONS.DOWNLOAD_GPX,
          'tap',
          { [ANALYTICS_PARAMS.EVENT_NAME]: event_name },
        );
      },
      
      [downloadGpx, event_name]
    );

  const isRegisterMode = useMemo(
    () => !rrUrl && !!eventRegisterUrl,
    [rrUrl, eventRegisterUrl]
  );

const handleExternalRegister = useCallback((url: string) => {
  const target = webUrlToOpen(url);
  if (!target) return;   // typed in the admin: a website, never another scheme
  Linking.openURL(target).catch((err) => {
    if (API_CONFIG.DEBUG) {
      console.error('❌ Failed to open register URL:', err);
    }
  });
}, []);

  // ✅ MAP CLICK HANDLER — open the live map for this distance
  const handleMapClick = useCallback(
    async (item: Distance) => {
      analyticsService.logInteraction(
        ANALYTICS_SCREENS.EVENT_DETAILS,     // correct as is — participant side
        // 'route' is the shared name for "opened the live map" across app and
        // web (one GA4 property). The button's LABEL is MAP; the element name
        // deliberately does not track the label.
        ANALYTICS_BUTTONS.ROUTE,
        'tap',
        { [ANALYTICS_PARAMS.EVENT_NAME]: event_name },
      );

      void analyticsService.markAsFollowerActive('view_live_route');  // was: await

      navigation.navigate('LiveTracking', {
        product_app_id: Number(product_app_id),
        product_option_value_app_id: Number(item.product_option_value_app_id),
        event_name,
        sourceScreen: 'EventDetails',
        sectionType: 'participant',
        sourceTab: 'live',
      });
    },
    [navigation, product_app_id, event_name],
  );

  // ✅ UNDO HANDLER
  const handleUndoClick = useCallback((item: Distance) => {
    if (API_CONFIG.DEBUG) {
      console.log('🔄 Undo clicked for:', item.distance_name);
    }
    setSelectedUndoItem(item);
    setUndoModalVisible(true);
  }, []);

  // ✅ CONFIRM UNDO
  const handleConfirmUndo = useCallback(async () => {
    if (!selectedUndoItem) return;

    if (API_CONFIG.DEBUG) {
      console.log('✅ Confirming undo for:', selectedUndoItem.distance_name);
    }

    setUndoModalVisible(false);
    await handleDelete(selectedUndoItem);
    setSelectedUndoItem(null);
  }, [selectedUndoItem, handleDelete]);

  const headerImage = event_image || fetchedImage;

  React.useEffect(() => {
    setImageLoading(true);
  }, [headerImage]);


  const renderListHeader = useCallback(() => {
    const isAnyRegistered = distances.some(
      (d) => d.registration_status === 'registered'
    );
    return (
      <View>
        {headerImage ? (
          <View style={[
            { width: '100%', aspectRatio: 612 / 428, justifyContent: 'center', alignItems: 'center',},
            headerLandscape && { aspectRatio: undefined, height: headerImageHeight },
          ]}>
            {imageLoading && (
              <ActivityIndicator
                size="large"
                color={palette.navy}
                style={{ position: 'absolute', zIndex: 1 }}
              />
            )}

            <Image
              source={{ uri: headerImage }}
              contentFit={detailsHeaderImageFit(headerLandscape)}
              cachePolicy="memory-disk"
              style={[{
                width: '100%',
                aspectRatio: 612 / 428,
                opacity: imageLoading ? 0 : 1,
              }, headerLandscape && { aspectRatio: undefined, height: '100%' }]}
              onLoad={() => setImageLoading(false)}
              onError={(e) => {
                console.log('❌ Image failed:', headerImage, e?.error);
                setImageLoading(false);
              }}
            />
          </View>
        ) : null}

        <View style={detailsStyles.infoBox}>
          <View style={detailsStyles.infoIconWrapper}>
            <AntDesign name="link" size={20} color={palette.ink} />
          </View>
          <Text style={detailsStyles.infoBoxText}>
            {t('details:connectInfo')}
          </Text>
        </View>

      </View>
    );
  }, [event_name, headerImage, distances, imageLoading, headerLandscape, headerImageHeight]);

  const renderItem = useCallback(({ item }: { item: Distance }) => {
    const isRegistering =
    registerLoading &&
    (registeringItemId === item.product_option_value_app_id ||
      confirmItem?.product_option_value_app_id === item.product_option_value_app_id ||
      selectedItem?.product_option_value_app_id === item.product_option_value_app_id);

    return (
      <View
        style={[
          commonStyles.card,
          { minHeight: 110, marginBottom: space.md, marginHorizontal: space.xl },
          // Deep-linked distance (email/campaign) — highlighted only.
          !!preselect_pov_id && preselect_pov_id === Number(item.product_option_value_app_id) && {
            borderWidth: 2,
            borderColor: palette.lime,
          },
        ]}
      >
        {/* ✅ Distance name on its own full-width line, no line limit (layout
            audit 2026-10-22): beside the button column it had ~99-169pt, so a
            single nl word ("Recreatieloop" 141pt, "Wandeltocht" 132pt at 20pt)
            broke mid-word at 360-414pt and long names were cut at 2 lines. */}
        <Text style={[commonStyles.title, { marginBottom: spacing.xs }]}>
          {item.distance_name}
        </Text>
        <View style={[detailsStyles.distance, buttonsBelow && detailsStyles.distanceStacked]}>
          <View style={[detailsStyles.distanceInfo, buttonsBelow && detailsStyles.distanceInfoStacked]}>

            <View style={detailsStyles.metaRow}>
              <Ionicons name="calendar-outline" size={14} color={palette.textBody} />
              <Text style={detailsStyles.metaText}>
                {/* translated month (the API sends English) — client 2026-10-23 */}
                {formatEventDate(item.race_date_formatted, t)}
              </Text>
            </View>

            <View style={detailsStyles.metaRow}>
              <Ionicons name="time-outline" size={15} color={palette.textBody} />
              <Text style={detailsStyles.metaText} numberOfLines={1}>
                {formatClockTime(item.race_time)}
              </Text>
            </View>

            {/* Tracking that comes free with the entry, because the organiser
                ticked this distance on the website event. Said here, on the
                distance itself, because this is where someone decides whether
                to track it — the profile card only tells them afterwards.
                Published to signed-out callers too, so it reads before login. */}
            {item.free_tracking_included === 1 && canShowConnectButton(item) && (
              <View style={detailsStyles.metaRow}>
                <Ionicons name="navigate-circle-outline" size={15} color={palette.lime} />
                <Text style={[detailsStyles.metaText, { color: palette.ink, fontFamily: fonts.bodySemi }]}>
                  {t('details:freeTrackingIncluded')}
                </Text>
              </View>
            )}

            {showResultsStats && (
              <View style={detailsStyles.metaRow}>
                <Feather name="users" size={16} color={palette.textMuted} />
                <Text style={detailsStyles.metaText}>
                  {item.participant_started_count} {t('details:athletes')}
                </Text>
              </View>
            )}

            {showResultsStats && (
              <View style={detailsStyles.metaRow}>
                <Ionicons name="ribbon-outline" size={15} color={palette.textBody} />
                <Text style={detailsStyles.metaText}>
                  {item.finished_count} {t('details:finished')}
                </Text>
              </View>
            )}

            {showResultsStats && (
              <View style={detailsStyles.metaRow}>
                <Ionicons name="close-circle-outline" size={15} color={palette.textBody} />
                <Text style={detailsStyles.metaTextRed}>
                  {item.dnf_count} {t('details:dnf')}
                </Text>
              </View>
            )}

            <View style={detailsStyles.metaRow}>
              <MaterialCommunityIcons name="timer-sand" size={15} color={palette.textBody} />
              <CountdownBadge
                days={item.countdown.days}
                hours={item.countdown.hours}
                minutes={item.countdown.minutes}
                status={item.countdown.status}
              />
            </View>
          </View>
          {!buttonsBelow && <View style={detailsStyles.verticalDivider} />}

          <View style={buttonsBelow ? detailsStyles.distanceButtonsBelow : { gap: spacing.sm }}>
            {canShowConnectButton(item) && (
            <TouchableOpacity
                style={[
                  detailsStyles.resultsButton,
                  buttonsBelow && detailsStyles.distanceButtonFull,
                  // ✅ Visibly busy while ANOTHER card's call runs (RN4, below).
                  registerLoading && !isRegistering && !isRegisterMode && { opacity: 0.5 },
                ]}
                onPress={() => {
                  if (isRegisterMode) {
                    handleExternalRegister(eventRegisterUrl);
                    return;
                  }
                  item.registration_status === 'registered'
                    ? handleUndoClick(item)
                    : handleConnectClick(item);
                }}
                // ✅ Every Connect / Undo is off while ANY register / unregister call
                // runs (app re-audit 2026-11-26, RN4): the hook takes one call at a
                // time (inFlightRef), so a tap on another card used to be dropped
                // with no sign. The website register link is not a call - it stays on.
                disabled={isRegistering || (registerLoading && !isRegisterMode)}
                activeOpacity={0.8}
              >
              {isRegistering ? (
                <ActivityIndicator size="small" color={palette.surface} />
              ) : (
                <Text style={detailsStyles.resultsButtonText}>
                {item.registration_status === 'registered'
                  ? t('details:undo')
                  : isRegisterMode
                    ? t('details:register')
                    : t('details:button')}
              </Text>
              )}
            </TouchableOpacity>
            )}

            {/* Visibility rule lives in useGpxDownload.canShowGpxButton so this
                tab and the follower one cannot drift apart. */}
            {canShowGpxButton(item, undefined, showGpx) && (
              <TouchableOpacity
                style={[detailsStyles.routeButton, buttonsBelow && detailsStyles.distanceButtonFull]}
                //onPress={() => handleGpxClick(item)}
                onPress={() => handleDownloadGpx(item)}
                activeOpacity={0.8}
              >
                <Text style={detailsStyles.routeButtonText}>
                  {t('details:gpx')}
                </Text>
              </TouchableOpacity>
            )}

            {/* ✅ MAP button — live tracking map for this distance */}
            <TouchableOpacity
              style={[detailsStyles.routeButton, buttonsBelow && detailsStyles.distanceButtonFull]}
              onPress={() => handleMapClick(item)}
              activeOpacity={0.8}
            >
              <Text style={detailsStyles.routeButtonText}>
                {t('details:map')}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    );
  }, [navigation, product_app_id, event_name, event_image, CountdownBadge, handleConnectClick, handleUndoClick, handleMapClick, handleGpxClick, handleDownloadGpx, handleExternalRegister, eventRegisterUrl, registerLoading, registeringItemId, confirmItem, selectedItem, t, showResults, showResultsStats, isRegisterMode, showGpx, preselect_pov_id, buttonsBelow]);

  if (loading) {
    return (
      <ActivityIndicator size="large" color={palette.navy} style={{ marginTop: 40 }} />
    );
  }

  if (hasError && !loading) {
    // A TAB, not a screen. The parent screen owns both insets - it renders
    // AppHeader (which carries the status bar) inside its own SafeAreaView with
    // edges={['bottom']}. A SafeAreaView here claimed 'top' a second time and
    // pushed the error state down below the header, so this is a plain View.
    return (
      <View style={commonStyles.container}>
        <StatusBar barStyle="dark-content" />
        <ErrorScreen
          type={error!.type}
          title={error!.title}
          message={error!.message}
          onRetry={() => { clearError(); fetchDistances(); }}
        />
      </View>
    );
  }

  if (distances.length === 0) {
    return (
      <ErrorScreen type="empty" title={t('details:distance.empty')} onRetry={() => { }} />
    );
  }

  return (
    <>
      <FlatList
        ref={listRef}
        data={distances}
        extraData={showResults}
        onScrollToIndexFailed={(info) => {
          // Rows have variable height — fall back to an estimate, then retry.
          listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: true });
          // The estimate alone can land rows away from the linked distance:
          // once the rows near it are rendered and measured, go to the real
          // index (once — see scrollRetriedRef).
          if (scrollRetriedRef.current) return;
          scrollRetriedRef.current = true;
          setTimeout(() => {
            try {
              listRef.current?.scrollToIndex({ index: info.index, animated: true, viewPosition: 0.2 });
            } catch { /* out of range — the highlight alone is enough */ }
          }, 100);
        }}
        keyExtractor={(item, index) => `${item.product_option_value_app_id}-${index}`}
        showsVerticalScrollIndicator={false}
        nestedScrollEnabled={true}
        contentContainerStyle={{ flexGrow: 1, paddingBottom: 48, }}
        renderItem={renderItem}
        ListHeaderComponent={renderListHeader}
      />

      <RegistrationModal
        visible={modalVisible}
        status={freeTrackingModalStatus(selectedItem)}
        registrationClosed={selectedItem?.registration_closed === 1}
        distanceName={selectedItem?.distance_name ?? ''}
        membershipLimit={selectedItem?.membership_limit}
        membershipStartDate={selectedItem?.membership_start_date}
        onClose={handleModalClose}
      />

      <ConfirmRaceResultModal
        visible={confirmModalVisible}
        data={confirmData}
        distanceName={confirmItem?.distance_name ?? ''}
        registerLoading={registerLoading}
        onConfirm={handleConfirmRegister}
        onClose={handleConfirmModalClose}
      />

      <SuccessCelebrationModal
        visible={successVisible}
        message={t('details:success.message')}
        onClose={handleSuccessModalClose}
        title={t('details:success.label')}
      />

      <UndoConfirmModal
        visible={undoModalVisible}
        distanceName={selectedUndoItem?.distance_name ?? ''}
        onConfirm={handleConfirmUndo}
        onClose={() => {
          setUndoModalVisible(false);
          setSelectedUndoItem(null);
        }}
      />

      <ErrorModal
        visible={errorModalVisible}
        titleKey={errorTitleKey}
        messageKey={errorMessageKey}
        onClose={handleErrorModalClose}
        onRetry={handleErrorRetry}
      />

      <RegistrationModal
        visible={liveTrackingModalVisible}
        status="connect_confirm"
        distanceName={liveTrackingItem?.distance_name ?? ''}
        /* free_tracking_entitled, not free_tracking_included: the badge on the
           distance advertises that the race includes tracking and is shown to
           everyone, but this modal says "included with YOUR entry", which is
           only true for someone the API confirms has a live paid website entry
           on this distance. An older API that does not send the field yields 0
           and the normal membership copy, which is the safe direction. */
        isFreeTracking={(liveTrackingItem?.free_tracking_entitled ?? 0) === 1}
        onClose={handleLiveTrackingClose}
        onConfirm={handleLiveTrackingConfirm}
      />
    </>
  );
};

export default DistanceTab;