import AsyncStorage from '@react-native-async-storage/async-storage';
import { GrantMap, grantsRequestField, parseIssuedGrant, pruneGrants, withGrant } from '../utils/trackingGrants';

/**
 * ✅ Live-tracking grants per runner (cyber audit item 11), see
 * utils/trackingGrants.ts. Kept in AsyncStorage so a fan who typed a private
 * runner's password still sees that runner after an app restart, for as long
 * as the grant lives (12 h by default); an expired one opens nothing and is
 * kept 30 days only so the server can say "ask again" (KEEP_EXPIRED_S). Dropped on
 * unfollow (that runner), and all of them on logout and on an account switch (tokenService); the server voids a grant when the runner
 * changes the password.
 *
 * Never throws: a storage failure means "no grant", i.e. today's behaviour.
 */
const STORAGE_KEY = '@PFSLive:trackingGrants';

let cache: GrantMap | null = null;
let loading: Promise<GrantMap> | null = null;

async function load(): Promise<GrantMap> {
  if (cache) return cache;
  if (!loading) {
    loading = (async () => {
      let parsed: any = null;
      try {
        const raw = await AsyncStorage.getItem(STORAGE_KEY);
        parsed = raw ? JSON.parse(raw) : null;
      } catch { /* unreadable → none */ }
      cache = pruneGrants(parsed);
      return cache;
    })().finally(() => { loading = null; });
  }
  return loading;
}

async function persist(map: GrantMap): Promise<void> {
  try {
    if (Object.keys(map).length === 0) await AsyncStorage.removeItem(STORAGE_KEY);
    else await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch { /* memory copy still serves this run */ }
}

export const trackingGrantStore = {
  /** Keep the grant a verify_tracking_password answer carried (none = no-op). */
  async saveFromVerify(customerAppId: number, data: any): Promise<void> {
    try {
      const grant = parseIssuedGrant(data);
      if (!grant) return;
      const next = withGrant(await load(), customerAppId, grant);
      cache = next;
      await persist(next);
    } catch { /* never fail the follow over it */ }
  },

  /** A grant is stored for this runner, expired or not (the server judges that one). */
  async has(customerAppId: number): Promise<boolean> {
    try { return String(customerAppId) in pruneGrants(await load()); } catch { return false; }
  },

  /** Unfollowed: this runner's grant goes. */
  async drop(customerAppId: number): Promise<void> {
    try {
      const map = await load();
      if (!(String(customerAppId) in map)) return;
      const { [String(customerAppId)]: _gone, ...rest } = map;
      cache = rest;
      await persist(rest);
    } catch { /* expires by itself */ }
  },

  /** Logout / another account: all of them go. */
  async clear(): Promise<void> {
    try { await load(); } catch { /* nothing readable */ }   // a read in flight would bring them back
    cache = {};
    await persist({});
  },

  /** `tracking_grants` for get_live_tracking_data, or null to leave it out. */
  async requestField(): Promise<Record<string, string> | null> {
    try {
      const map = await load();
      const live = pruneGrants(map);
      if (Object.keys(live).length !== Object.keys(map).length) {
        cache = live;
        void persist(live);
      }
      return grantsRequestField(live);
    } catch {
      return null;
    }
  },
};
