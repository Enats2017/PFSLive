import { favouritesApi } from './favourites';
import { trackingGrantStore } from './trackingGrantStore';

/**
 * ✅ Followed private runners this phone never unlocked (cyber audit 05.04):
 * followed before the shop's grant switch was on, or on another phone. The shop
 * keeps them out of `tracking_locked` on purpose (it would tell a stranger who is
 * private), but its follow list of the event carries `password_protected`.
 *
 * Only when the live-map answer HAS `tracking_locked` (even empty): that is the
 * switch being on. Off, everyone is shown and a password would unlock nothing.
 * Partner events only: that list knows no custom events, whose ids overlap.
 */
export interface PrivateFollow { id: number; name: string }

const FRESH_MS = 5 * 60 * 1000;         // a runner may press Start later
const RETRY_MS = 60 * 1000;
const MAX_PAGES = 5;

let cached: { key: string; until: number; list: Promise<PrivateFollow[]> } | null = null;

async function fetchSendingPrivate(productAppId: number): Promise<PrivateFollow[]> {
  const out: PrivateFollow[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await favouritesApi.getFavourites({ product_app_id: productAppId, page });
    for (const f of res.favourites ?? []) {
      const id = Number(f.customer_app_id);
      // Nothing to unlock while they send no position.
      if (!(id > 0) || Number(f.password_protected) !== 1 || Number(f.live_tracking_activated) !== 1) continue;
      if (f.participant_status === 'finished' || out.some((o) => o.id === id)) continue;
      out.push({ id, name: (f.name || `${f.firstname ?? ''} ${f.lastname ?? ''}`).trim() });
    }
    if (page >= (res.pagination?.total_pages ?? 1)) break;
  }
  return out;
}

export async function privateFollowsWithoutGrant(o: {
  locked: unknown;
  productAppId: number;
  isCustomEvent: boolean;
  followedIds: number[];
  hasBibs?: boolean;
  followsKey: string;
  selfId: number | null;
}): Promise<PrivateFollow[]> {
  if (!Array.isArray(o.locked) || o.isCustomEvent) return [];
  try {
    const others = o.followedIds.filter((id) => id !== o.selfId);
    const known = await Promise.all(others.map((id) => trackingGrantStore.has(id)));   // memory, not one read each
    if (!o.hasBibs && known.every(Boolean)) return [];

    const key = `${o.productAppId}|${o.followsKey}`;
    if (!cached || cached.key !== key || Date.now() >= cached.until) {
      const before = cached?.key === key ? cached.list : null;   // a failed refresh keeps it
      const entry = { key, until: Date.now() + FRESH_MS, list: fetchSendingPrivate(o.productAppId) };
      entry.list = entry.list.catch(() => { entry.until = Date.now() + RETRY_MS; return before ?? []; });
      cached = entry;
    }
    const list = await cached.list;
    const skip = await Promise.all(list.map(async (r) => (await trackingGrantStore.has(r.id)) || trackingGrantStore.hasNoPassword(r.id)));
    return list.filter((r, i) => !skip[i] && r.id !== o.selfId);
  } catch {
    return [];
  }
}
