/**
 * ✅ Checks for URLs that come from the API before Linking.openURL gets them
 * (cyber audit 2026-12-24). openURL starts ANY app for ANY scheme (intent:,
 * tel:, file:, our own livio:), so each caller says what it expects.
 * Regex, not URL(): React Native's URL class does not parse hosts reliably.
 */
function parts(url: unknown): { scheme: string; host: string } | null {
  if (typeof url !== 'string') return null;
  // No spaces, control characters or backslashes: browsers read '\' as '/'.
  if (/[\s\\\u0000-\u001f]/.test(url.trim())) return null;
  const m = /^(https?):\/\/([^/?#]+)/i.exec(url.trim());
  if (!m || m[2].includes('@')) return null;   // user@host hides the real host
  return { scheme: m[1].toLowerCase(), host: m[2].toLowerCase().replace(/:\d+$/, '') };
}

/** An external website (an organiser's own registration page may still be http). */
export const isWebUrl = (url: unknown): url is string => parts(url) !== null;

/**
 * The website link to open, or null. The API HTML-escapes event_register_url
 * ("?a=1&amp;b=2"): opened like that, the organiser's page misses parameters.
 * Decoded first, checked after.
 */
export const webUrlToOpen = (url: unknown): string | null => {
  if (typeof url !== 'string') return null;
  const plain = url.trim().replace(/&amp;/gi, '&');
  return isWebUrl(plain) ? plain : null;
};

/** Our own pages: https only. */
export const isHttpsUrl = (url: unknown): url is string => parts(url)?.scheme === 'https';

const STORE_HOSTS = ['apps.apple.com', 'itunes.apple.com', 'play.google.com'];

/** The App Store / Play Store page of the update prompt. */
export const isStoreUrl = (url: unknown): url is string => {
  const p = parts(url);
  return !!p && p.scheme === 'https' && STORE_HOSTS.includes(p.host);
};
