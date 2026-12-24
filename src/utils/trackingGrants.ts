/**
 * ✅ Live-tracking password grants (cyber audit item 11, 2026-12-24).
 *
 * With the server switch LIVIO_TRACKING_GRANT on, a right password in
 * verify_tracking_password_api.php also answers `grant` (a signed token) and
 * `grant_expires` (unix seconds, 12 h by default). get_live_tracking_data_api
 * shows a PRIVATE runner's position only to a request that carries a valid
 * grant for that runner: `tracking_grants: {"<customer_app_id>": "<grant>"}`.
 * Switch off: no grant is answered, nothing is stored, nothing is sent - the
 * requests stay exactly as before (and so does the server's cache key).
 *
 * Pure (no storage), tested by npm run test:tracking-grants. The store is
 * services/trackingGrantStore.ts.
 */

export interface StoredGrant {
  grant: string;
  /** unix seconds, the server's grant_expires */
  expires: number;
}

/** customer_app_id (as a string key) → grant */
export type GrantMap = Record<string, StoredGrant>;

// TrackingGrant::fromRequest reads at most 200 and valid() refuses > 400 chars.
export const MAX_GRANTS = 200;
export const MAX_GRANT_LENGTH = 400;
// An expired grant opens nothing, but the server names the runner in
// `tracking_locked` ("ask the password again") only to a phone that still sends
// the old one, up to 30 days after its end (TrackingGrant::issuedFor).
export const KEEP_EXPIRED_S = 30 * 86400;

export const nowSeconds = (nowMs: number = Date.now()): number => Math.floor(nowMs / 1000);

function validId(id: unknown): string | null {
  const s = String(id ?? '');
  return /^[1-9][0-9]{0,18}$/.test(s) ? s : null;
}

function validGrant(g: any, now: number): StoredGrant | null {
  if (!g || typeof g.grant !== 'string') return null;
  const grant = g.grant;
  const expires = Number(g.expires);
  if (grant === '' || grant.length > MAX_GRANT_LENGTH) return null;
  if (!Number.isFinite(expires) || expires + KEEP_EXPIRED_S <= now) return null;
  return { grant, expires: Math.floor(expires) };
}

/**
 * The grant in a verify_tracking_password `data`, or null when none came
 * (switch off, public runner) or it is malformed. Not judged by the phone's own
 * clock, which can run ahead.
 */
export function parseIssuedGrant(data: any, now: number = nowSeconds()): StoredGrant | null {
  if (!data || typeof data !== 'object') return null;
  return validGrant({ grant: data.grant, expires: data.grant_expires }, now);
}

/** Only well-formed grants, up to KEEP_EXPIRED_S past their end; the ones expiring last kept past MAX_GRANTS. */
export function pruneGrants(map: any, now: number = nowSeconds()): GrantMap {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  const kept: [string, StoredGrant][] = [];
  for (const key of Object.keys(map)) {
    const id = validId(key);
    const g = id ? validGrant(map[key], now) : null;
    if (id && g) kept.push([id, g]);
  }
  kept.sort((a, b) => b[1].expires - a[1].expires);
  const out: GrantMap = {};
  for (const [id, g] of kept.slice(0, MAX_GRANTS)) out[id] = g;
  return out;
}

/** The map with this runner's grant set (a newer one replaces the old). */
export function withGrant(map: GrantMap, customerAppId: unknown, grant: StoredGrant | null, now: number = nowSeconds()): GrantMap {
  const id = validId(customerAppId);
  if (!id || !grant) return pruneGrants(map, now);
  return pruneGrants({ ...map, [id]: grant }, now);
}

/**
 * The first runner of `tracking_locked` that was not answered yet, or null.
 * Absent (switch off, older server) or malformed = nobody.
 */
export function nextLockedRunner(listed: unknown, answered: (id: number) => boolean): number | null {
  if (!Array.isArray(listed)) return null;
  for (const v of listed) {
    const id = validId(v);
    if (id && !answered(Number(id))) return Number(id);
  }
  return null;
}

/** The `tracking_grants` field for a live-map request, or null = leave it out. */
export function grantsRequestField(map: GrantMap, now: number = nowSeconds()): Record<string, string> | null {
  const live = pruneGrants(map, now);
  const ids = Object.keys(live);
  if (ids.length === 0) return null;
  const out: Record<string, string> = {};
  for (const id of ids) out[id] = live[id].grant;
  return out;
}
