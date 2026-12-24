import AsyncStorage from '@react-native-async-storage/async-storage';
import { tokenService } from './tokenService';
import { trackingLifecycle } from './trackingLifecycle';
import { createUnauthorizedHandler, createLoginResetGate } from './unauthorizedGuard';

/**
 * ✅ App wiring of unauthorizedGuard (cyber audit item 13): a 401 on any
 * authenticated call logs this phone out locally and lands on LoginScreen,
 * once. See unauthorizedGuard.ts for the rules.
 */

// Re-declared (gpsService owns it) to keep api.ts → here free of the GPS
// module graph; renaming the key = grep the literal across src/services/.
const TRACKING_PARAMS_KEY = '@PFSLive:trackingParams';

// AppNavigator registers its AuthContext logout (clears a pending Connect,
// flips isLoggedIn, detaches the Firebase user id) and a reset of its
// navigationRef here. Absent in a headless task: then only the token is wiped.
// Registered rather than imported: api.ts loads this module, and it must stay
// free of React Navigation (the node test harnesses load the real api.ts).
export interface SessionEndedHandlers {
  logout: () => void | Promise<void>;
  resetToLogin: () => void;
}
let handlers: SessionEndedHandlers | null = null;
export function setSessionEndedHandler(h: SessionEndedHandlers | null): void {
  handlers = h;
}

const loginResetGate = createLoginResetGate();

/**
 * May this caller reset the stack to LoginScreen? False when that happened a
 * moment ago: the 401 handler and a screen's own session-expired handler both
 * send the user there, and a second reset would be a second navigation.
 */
export function claimLoginReset(): boolean {
  return loginResetGate.tryClaim();
}

function resetToLogin(): void {
  if (handlers && claimLoginReset()) handlers.resetToLogin();
}

const handler = createUnauthorizedHandler({
  getStoredToken: () => tokenService.getToken(),
  isTrackingLive: async () => {
    if (trackingLifecycle.isStarting()) return true;
    try {
      return (await AsyncStorage.getItem(TRACKING_PARAMS_KEY)) !== null;
    } catch {
      return true;   // unreadable → do not risk ending a race session
    }
  },
  endLocalSession: async () => {
    await tokenService.removeToken();
    if (handlers) await handlers.logout();
  },
  goToLogin: () => {
    setTimeout(() => resetToLogin(), 50);
  },
});

/** A 401 was answered to a request sent with `requestToken`. Call synchronously. */
export const notifyUnauthorized = handler.notify;
/** An explicit logout ended this token: its own 401s change nothing. */
export const markSessionEnded = handler.markEnded;
/** Wait for a 401 logout in progress (save a pending Connect only after it). */
export const unauthorizedSettled = handler.settled;
