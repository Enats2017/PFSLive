import AsyncStorage from '@react-native-async-storage/async-storage';
import { GrantMap, grantsRequestField, parseIssuedGrant, pruneGrants, withGrant } from '../utils/trackingGrants';

/**
 * ✅ Live-tracking grants per runner (cyber audit item 11), see
 * utils/trackingGrants.ts. Kept in AsyncStorage so a fan who typed a private
 * runner's password still sees that runner after an app restart, for as long
 * as the grant lives (12 h by default); expired ones are dropped on every read
 * and write. Not tied to the account: a grant proves the password was known,
 * the server voids it when the runner changes the password.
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
