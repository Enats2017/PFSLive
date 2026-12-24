// ✅ CRITICAL: Import gesture handler FIRST, before anything else
import 'react-native-gesture-handler';

import React, { useEffect, useState } from 'react';
import { View, ActivityIndicator, StyleSheet, LogBox, NativeModules, AppState, Linking, Platform, BackHandler } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import Mapbox from '@rnmapbox/maps';
import { AppNavigator } from './src/navigation/AppNavigator';
import { loadLanguage } from './src/i18n';
import { useLanguageStore } from './src/store/useLanguageStore';
import Toast from "react-native-toast-message";
import { toastConfig } from "./utils/toastConfig";
import './src/services/gpsService';
import { navigationRef } from './src/navigation/navigationRef';
import { API_CONFIG } from './src/constants/config';
import { useVersionCheck } from './src/hooks/useVersionCheck';
import { versionService } from './src/services/versionService';
import { UpdateRequiredModal } from './src/components/UpdateRequiredModal';
import { analyticsService } from './src/services/analyticsService';
import { raceReadyService } from './src/services/raceReadyService';
import { parseQuery, parseEventLink, positiveInt, whenNavigatorReady, isRepeatLink, sharedGpxFromUrl, isSharedContentUri } from './src/utils/deepLink';
import { useFonts } from 'expo-font';
import { Poppins_500Medium, Poppins_600SemiBold } from '@expo-google-fonts/poppins';
import { Inter_400Regular, Inter_500Medium, Inter_600SemiBold } from '@expo-google-fonts/inter';

const MAPBOX_TOKEN = process.env.EXPO_PUBLIC_MAPBOX_TOKEN || '';

// ✅ Global JS error backstop — runs in BOTH dev AND production.
// Under the New Architecture (RN 0.81+) an uncaught JS error becomes a fatal
// SIGABRT crash (these were silently swallowed on the old architecture). This
// logs any stray error and keeps it from hard-crashing the app. It MUST live
// at module top-level, NOT inside `if (__DEV__)`, or production gets no cover.
const _defaultHandler = (ErrorUtils as any).getGlobalHandler?.();
(ErrorUtils as any).setGlobalHandler((error: any, isFatal: boolean) => {
  console.log('🌐 Global JS error:', isFatal, error?.message, '\n', error?.stack);
  // Swallowing (not calling _defaultHandler) keeps a single stray error from
  // killing the app. To restore hard-crash-on-fatal, uncomment:
  // if (isFatal && _defaultHandler) _defaultHandler(error, isFatal);
});

// ✅ Dev-only: silence the redbox overlay and route console.error to log.
if (__DEV__) {
  LogBox.ignoreAllLogs(true);
  console.error = (...args: any[]) => {
    console.log('[ERROR]', ...args);
  };
}

// ✅ Navigate to PersonalEvent with GPX file pre-selected
//
// Single chokepoint for BOTH share-intent paths — the iOS file:// deep link
// and the Android GpxShare native module both land here — so the analytics
// call lives here rather than being duplicated at each call site.
// Logged once at entry, NOT inside the navigationRef retry interval below,
// which can tick up to 50 times before the navigator is ready.
// The file-picker path is separate and lives in useFileUpload.
const navigateToPersonalEvent = (uri: string, fileName: string) => {
  // ✅ The same file twice within 2 s is one share (audit 2026-11-26): an iOS
  // cold start delivers it through getInitialURL AND the 'url' event, which
  // pushed two PersonalEvent forms and counted the import twice.
  if (isRepeatLink(`gpx:${uri}`)) return;

  void analyticsService.logGpxImported('share_intent');

  // ✅ whenNavigatorReady (20 s), not a private 5 s poll (audit 2026-11-26): a
  // slow cold start (fonts + token read) takes longer than 5 s on old phones
  // (see deepLink.ts), and the share was dropped — on Android for good, since
  // GpxShare.getIntent() has already cleared it.
  whenNavigatorReady(() => {
    navigationRef.current?.navigate('PersonalEvent', { sharedFileUri: uri, sharedFileName: fileName });
  });
};

/**
 * ✅ Root-level update gate.
 *
 * Rendered as a sibling of AppNavigator so the modal sits above EVERY screen.
 * Previously the version check lived in a useFocusEffect on HomeScreen, which
 * meant a user who opened the app onto LiveTracking (or any other screen) and
 * never returned Home was never checked — the sessions a forced update most
 * needs to reach were exactly the ones it couldn't.
 */
function RootUpdateGate() {
  const { updateInfo, visible, dismiss } = useVersionCheck();

  // A forced update can't be dismissed, so also swallow the Android hardware
  // back button while it's showing — otherwise back dismisses the modal and
  // leaves the user in an app we've declared unusable.
  useEffect(() => {
    if (!visible || !updateInfo?.isForced) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, [visible, updateInfo?.isForced]);

  if (!updateInfo || !visible) return null;

  // Prop order and names match HomeScreen's existing usage (line 1551).
  return (
    <UpdateRequiredModal
      visible={visible}
      isForced={updateInfo.isForced}
      currentVersion={updateInfo.currentVersion}
      latestVersion={updateInfo.latestVersion}
      title={updateInfo.title}
      message={updateInfo.message}
      onUpdate={() => versionService.openStore(updateInfo.updateUrl)}
      onLater={updateInfo.isForced ? undefined : dismiss}
    />
  );
}

export default function App() {
  const [isReady, setIsReady] = useState(false);
  const { changeLanguage } = useLanguageStore();

  // ✅ The design system is Poppins (display) + Inter (body). Until this resolves
  // every screen renders in the platform default, which is a visibly different
  // face — so the app is held on the loading view until the fonts are in.
  // `fontError` is deliberately treated as "carry on": a missing font is a
  // cosmetic fallback, never a reason to block a runner from starting a race.
  const [fontsLoaded, fontError] = useFonts({
    Poppins_500Medium,
    Poppins_600SemiBold,
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
  });

  useEffect(() => {
    const initializeApp = async () => {
      try {
        console.log('🚀 App initializing...');

        if (MAPBOX_TOKEN) {
          Mapbox.setAccessToken(MAPBOX_TOKEN);
          console.log('✅ Mapbox initialized');
        } else {
          console.warn('⚠️ Mapbox token missing');
        }

        const savedLang = await loadLanguage();
        if (savedLang !== 'en') {
          await changeLanguage(savedLang);
          console.log('✅ Language restored:', savedLang);
        }

        setIsReady(true);
        console.log('✅ App ready');
      } catch (error) {
        console.log('❌ App initialization error:', error);
        setIsReady(true);
      }
    };

    initializeApp();
  }, []);

  // ✅ Handle deep link from email verification — livio://registration-confirmed
  useEffect(() => {
    const handleDeepLink = ({ url }: { url: string }) => {
      // ✅ iOS document open: WhatsApp/Files deliver a file:// URL to the app Inbox.
      // Android handles GPX opens via the GpxShare native module (separate effect),
      // so restrict this to iOS to avoid double-firing navigation.
      // A shared FILE only — never one of our own livio:// links that merely
      // ends in ".gpx" (e.g. an event_name), which went to PersonalEvent.
      const sharedGpx = Platform.OS === 'ios' ? sharedGpxFromUrl(url) : null;
      if (sharedGpx) {
        navigateToPersonalEvent(sharedGpx.uri, sharedGpx.fileName);
        return;
      }
      
      // Some iOS builds deliver a cold-start link through BOTH getInitialURL
      // and the 'url' event; both now wait for the navigator, so drop the
      // repeat or the event screen is pushed twice.
      if (url && isRepeatLink(url)) return;

      if (url?.startsWith('livio://registration-confirmed')) {
        if (API_CONFIG.DEBUG) console.log('✅ Deep link: registration confirmed', url);
        // Parse query params from deep link URL ('+' → space, see deepLink.ts)
        const params = parseQuery(url);
        const product_app_id = positiveInt(params.product_app_id);
        // Display-only text any page can put in the link: keep it short.
        const event_name = (params.event_name ?? '').slice(0, 120);
        // Cold start from the email: wait for the navigator, or the navigate
        // below does nothing and the runner lands on Home.
        whenNavigatorReady(() => {
          if (product_app_id && event_name) {
            // ✅ refresh_nonce: the list refetches past its 30 s cache, so the runner sees
            // "registered" and not the cached Connect (re-audit 2026-11-26, RN2).
            navigationRef.current?.navigate('EventDetails', { product_app_id, event_name, auto_register_id: null, refresh_nonce: Date.now() });
            // The email-verified connect completes HERE, not in-app (the
            // ParticipantResult path ends in a verification email), so this is
            // the runner's "just connected" moment — open Get race-ready on top
            // of the event, if anything is missing. Once per race.
            setTimeout(() => {
              void raceReadyService.maybeOpen({
                raceKey: product_app_id,
                raceName: event_name,
                source: 'email_confirm',
                onlyFromRoute: 'EventDetails',
              });
            }, 800);
          } else {
            navigationRef.current?.navigate('ParticipantEvent');
          }
        });
        return;
      }

      // ✅ livio://event?product_app_id=..&event_name=..&pov=..
      // Opens an event with a distance PRESELECTED for emails/campaign links.
      // Never registers: preselect_pov_id only highlights, so the runner still
      // makes the final "connect me" tap — connecting is what uses up a
      // tracking session. (auto_register_id would register on arrival.)
      // Exactly livio://event (not livio://events…, a different future link).
      if (url && /^livio:\/\/event(\?|$)/.test(url)) {
        const link = parseEventLink(url);
        whenNavigatorReady(() => {
          // Same rule as registration-confirmed: no event_name → the events
          // list (EventDetails' header would be blank).
          if (link && link.event_name) {
            navigationRef.current?.navigate('EventDetails', {
              product_app_id: link.product_app_id,
              event_name: link.event_name,
              auto_register_id: null,
              preselect_pov_id: link.preselect_pov_id,
            });
          } else {
            navigationRef.current?.navigate('ParticipantEvent');
          }
        });
      }
    };

    // App already open — handle incoming deep link
    const subscription = Linking.addEventListener('url', handleDeepLink);

    // App was closed — check if launched via deep link
    Linking.getInitialURL().then(url => {
      if (url) handleDeepLink({ url });
    });

    return () => subscription.remove();
  }, []);

  // ✅ Handle GPX share intent — checks on startup and when app returns to foreground
  useEffect(() => {
    if (!isReady) return;

    const checkGpxIntent = async () => {
      try {
        const result = await NativeModules.GpxShare?.getIntent?.();
        if (!result || !isSharedContentUri(result.uri)) return;
        navigateToPersonalEvent(result.uri, result.fileName);
      } catch (err) {
        if (API_CONFIG.DEBUG) console.log('❌ GpxShare.getIntent error:', err);
      }
    };

    checkGpxIntent();

    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') checkGpxIntent();
    });

    return () => subscription.remove();
  }, [isReady]);

  if (!isReady || (!fontsLoaded && !fontError)) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator size="large" color="#DC143C" />
      </View>
    );
  }
  
  return (
    <SafeAreaProvider>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <AppNavigator />
        {/* Above the navigator so the update modal covers every screen. */}
        <RootUpdateGate />
        <Toast
          config={toastConfig}
          position="top"
          topOffset={60}
        />
      </GestureHandlerRootView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  loading: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#1a1a1a',
  },
});