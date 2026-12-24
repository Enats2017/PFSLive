/**
 * ✅ One HTTP 401 → one local logout (cyber audit item 13, 2026-12-24).
 *
 * The server answers 401 on every authenticated endpoint once the Bearer token
 * is unknown, revoked or expired (AuthToken.php; logout_api.php revokes, a
 * password change on ANOTHER phone revokes this one, and the 90-day expiry is
 * switched on only once the apps send the user to the login on a 401). Before,
 * each screen found out on its own - most showed "Session expired", some
 * nothing - and the dead token stayed stored.
 *
 * Pure, no React / storage / network (all injected), so it is tested directly:
 *   npm run test:session-expiry
 *
 * Rules:
 *  - Only a request that carried a USER token counts (64 hex, AuthToken
 *    format). No token / "Bearer null" (a fan) is no session to end.
 *  - Once per token: the first 401 ends the session, every other request that
 *    was in flight with the same token is ignored - no loop, one navigation.
 *  - A newer login (stored token differs) is never logged out by an old reply.
 *  - Live tracking keeps its session: HomeScreen.handleUnauthorized keeps the
 *    token mid-race so the fix queue survives, and asks the runner to log in
 *    again. Ending the session here would undo that, so a 401 while tracking
 *    (or a Start) is left to HomeScreen, and a later 401 is looked at again.
 */

export const USER_TOKEN_RE = /^[0-9a-f]{64}$/i;

/** The user token a request was sent with (axios / fetch headers), or null. */
export function bearerFromHeaders(headers: any): string | null {
  if (!headers) return null;
  let raw: unknown = typeof headers.get === 'function' ? headers.get('Authorization') : undefined;
  if (raw == null) raw = headers.Authorization ?? headers.authorization;
  if (typeof raw !== 'string') return null;
  const m = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return m && USER_TOKEN_RE.test(m[1]) ? m[1] : null;
}

export interface UnauthorizedDeps {
  getStoredToken(): Promise<string | null>;
  isTrackingLive(): Promise<boolean>;
  /** Same local steps as every other logout: token wiped, AuthContext logout. */
  endLocalSession(): Promise<void>;
  goToLogin(): void;
}

export function createUnauthorizedHandler(deps: UnauthorizedDeps) {
  // The token whose session is already ended (or being ended) here.
  let ended: string | null = null;
  let inFlight: Promise<void> | null = null;

  return {
    /**
     * Call SYNCHRONOUSLY where the 401 is seen (interceptor / fetch site),
     * before the caller's own catch runs, so `settled()` already covers it.
     */
    notify(requestToken: string | null | undefined): void {
      if (!requestToken || !USER_TOKEN_RE.test(requestToken)) return;
      if (requestToken === ended) return;
      ended = requestToken;
      const run: Promise<void> = (async () => {
        try {
          const stored = await deps.getStoredToken();
          if (stored && stored !== requestToken) return;   // a newer login: leave it alone
          if (await deps.isTrackingLive()) {
            ended = null;                                  // HomeScreen's rule; look again later
            return;
          }
          await deps.endLocalSession();
          deps.goToLogin();
        } catch {
          /* best effort: the screen's own session_expired handling still runs */
        }
      })();
      const tracked: Promise<void> = run.finally(() => {
        if (inFlight === tracked) inFlight = null;
      });
      inFlight = tracked;
    },

    /** An explicit logout ends this token itself: its own 401s are no news. */
    markEnded(token: string | null | undefined): void {
      if (token) ended = token;
    },

    /** Resolves once a logout started by a 401 is done (at once when none is). */
    settled(): Promise<void> {
      return inFlight ?? Promise.resolve();
    },
  };
}

/**
 * ✅ At most one reset to LoginScreen per burst. The 401 handler and the
 * screen's own "Session expired" handler both send the user to the login;
 * a second reset within the window would be a second navigation.
 */
export function createLoginResetGate(windowMs: number = 2000) {
  let last = -Infinity;
  return {
    tryClaim(now: number = Date.now()): boolean {
      if (now - last < windowMs) return false;
      last = now;
      return true;
    },
  };
}
