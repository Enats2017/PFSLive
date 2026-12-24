/**
 * ✅ What a build may do, from EXPO_PUBLIC_ENV (cyber audit 2026-12-24).
 *
 * FAIL CLOSED: only 'development' and 'preview' (our own internal builds) are
 * test builds. A missing or misspelled value is a production build, so a store
 * build made without the variable can never get debug logs or http.
 * app.config.js has the same rule for the native side (cleartext, ATS).
 */
export const isTestBuild = (env: string | undefined): boolean =>
  env === 'development' || env === 'preview';

/**
 * The API base URL, only from the app config. '' when it is missing, or when a
 * production build is given anything but https: every call then fails visibly
 * instead of sending a login to a LAN address or in clear text.
 */
export const resolveBaseUrl = (envUrl: string | undefined, env: string | undefined): string => {
  const url = (envUrl ?? '').trim();
  if (/^https:\/\//i.test(url)) return url;
  if (isTestBuild(env) && /^http:\/\//i.test(url)) return url;
  return '';
};
