import { useState, useCallback, useEffect, useRef } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  getFollowedUsers,
  getFollowedBibs,
  smartFollow,
  smartUnfollow,
  getFollowStatus,
  clearCache,
  followUser,
  unfollowUser,
} from "../utils/followStorage";
import { toastSuccess, toastError } from "../../utils/toast";
import { followService } from "../services/followService";
import { analyticsService } from "../services/analyticsService";
import { ANALYTICS_PARAMS } from "../constants/analyticsScreens";
import { maybePromptNotificationsAfterFollow } from "../store/useFollowPromptStore";

interface UseFollowManagerResult {
  followedUsers: Set<number>;
  followedBibs: Map<number, Set<string>>;
  followingInProgress: Set<string>;
  isFollowed: {
    (customerId: number | null | undefined): boolean;
    (productAppId: number, bib: string, customerAppId?: number | null): boolean;
  };
  isLoading: {
    (customerId: number | null | undefined): boolean;
    (productAppId: number, bib: string, customerAppId?: number | null): boolean;
  };
  toggleFollow: {
    (customerId: number | null | undefined): Promise<void>;
    (
      productAppId: number,
      bib: string,
      customerAppId?: number | null,
    ): Promise<void>;
  };
  refreshFollowedUsers: () => Promise<void>;
  passwordModalVisible: boolean;
  isVerifying: boolean;
  passwordError: string;
  handleFollowPress: (participant: {
    customer_app_id: number | null | undefined;
    password_protected: 0 | 1;
    bib_number?: number | string | null;
  }) => void;
  handlePasswordSubmit: (password: string) => Promise<void>;
  handlePasswordModalClose: () => void;
}

/**
 * Analytics context for follow events. Optional and additive — every existing
 * useFollowManager(t) / useFollowManager(t, id) / useFollowManager(t, id, cb)
 * call site keeps working untouched.
 *
 * The hook has no idea which screen it is on or which race is showing, so
 * without this a follow_toggle could only say "someone followed somebody,
 * somewhere". Callers that DO know pass it in.
 */
export interface FollowAnalyticsContext {
  /** An ANALYTICS_SCREENS value — where the follow control was pressed. */
  screenName?: string;
  /** Race title. Only meaningful for bib (event-scoped) follows. */
  raceName?: string;
  /**
   * oc_product_app.product_app_id. Sent ALONGSIDE raceName, not instead of it.
   *
   * race_name is the LOCALISED title — event_list_api.php returns
   * COALESCE(pla.name, pa.name) for the caller's language — so one race can reach
   * GA4 under several names (Dinant arrives as three). It is also a different
   * column from the one participant-side events use, so follower and participant
   * events for the same race never join on name. race_id is stable across both
   * languages and both families, which makes it the only sound join key.
   */
  raceId?: number | string;
}

/**
 * Role classifier only — NEVER part of the follow. It used to be awaited
 * inside the follow's try: an analytics rejection showed the error toast and
 * rolled the button back for a follow that had already been saved.
 */
function markFollowerActive(): void {
  try {
    void Promise.resolve(analyticsService.markAsFollowerActive('follow_participant')).catch(() => { /* analytics only */ });
  } catch { /* analytics only */ }
}

/** A second toggle of the same row this soon after the first finished is a double tap. */
const TOGGLE_COOLDOWN_MS = 600;

export function useFollowManager(
  t: any,
  productAppId?: number,
  onFollowSuccess?: () => void,
  analyticsContext?: FollowAnalyticsContext,
): UseFollowManagerResult {
  // Destructured to primitives: callers pass an inline object literal, whose
  // identity changes every render and would invalidate the useCallbacks below.
  const analyticsScreen = analyticsContext?.screenName;
  const analyticsRaceName = analyticsContext?.raceName;
  const analyticsRaceId = analyticsContext?.raceId;

  // Only include keys that actually have a value — GA4 treats an empty string
  // as a real value in reports, which is worse than the row being absent.
  const followParams = useCallback(
    (extra?: Record<string, string | number | boolean>) => {
      const params: Record<string, string | number | boolean> = { ...(extra ?? {}) };
      if (analyticsScreen) params.ui_screen = analyticsScreen;
      if (analyticsRaceName) params[ANALYTICS_PARAMS.EVENT_NAME] = analyticsRaceName;
      if (analyticsRaceId != null && String(analyticsRaceId) !== '') {
        params[ANALYTICS_PARAMS.RACE_ID] = String(analyticsRaceId);
      }
      return params;
    },
    [analyticsScreen, analyticsRaceName, analyticsRaceId],
  );

  const [followedUsers, setFollowedUsers] = useState<Set<number>>(new Set());
  const [followedBibs, setFollowedBibs] = useState<Map<number, Set<string>>>(
    new Map(),
  );
  const [followingInProgress, setFollowingInProgress] = useState<Set<string>>(
    new Set(),
  );
  // ✅ The in-flight guard itself. followingInProgress is STATE: a fast
  // double tap runs both presses against the same render, so both saw it
  // empty and ran two follows (two toasts, two follow_toggle events). The ref
  // is claimed synchronously; the state only drives the spinners.
  const inFlightRef = useRef<Set<string>>(new Set());
  // ✅ When each key's last toggle FINISHED. A follow is local-only and done in
  // ~10-50 ms, so inFlightRef no longer blocks the second half of a double tap
  // — follow, then straight away unfollow (two toasts, nothing followed). A
  // second toggle of the same row within TOGGLE_COOLDOWN_MS is that double tap,
  // not a decision (audit 2026-11-26 #7).
  const settledAtRef = useRef<Map<string, number>>(new Map());
  // ✅ Password submit, claimed synchronously. isVerifying is STATE (the
  // button's `disabled`): a double tap ran two verifications against the same
  // render, and on event screens the second toggle read "followed" from
  // storage and unfollowed again (audit 2026-11-26 #5).
  const submittingRef = useRef(false);
  // Bumped when the password sheet is closed: a verification still in flight
  // for a sheet the user dismissed must not follow anyway (audit 2026-11-26 #6).
  const passwordSheetGenRef = useRef(0);
  const justSettled = (key: string): boolean => {
    const at = settledAtRef.current.get(key);
    return at !== undefined && Date.now() - at < TOGGLE_COOLDOWN_MS;
  };

  const [passwordModalVisible, setPasswordModalVisible] = useState(false);
  const [pendingFollow, setPendingFollow] = useState<{
    customerAppId: number;
    productAppId?: number;
    bib?: string;
  } | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [passwordError, setPasswordError] = useState("");

  const loadFollowedData = useCallback(async () => {
    try {
      const customers = await getFollowedUsers();

      const bibMap = new Map<number, Set<string>>();

      try {
        const allBibsRaw = await AsyncStorage.getItem("followed_bibs_by_product");
        if (allBibsRaw) {
          const allBibsParsed = JSON.parse(allBibsRaw) as Record<
            string,
            string[]
          >;

          Object.entries(allBibsParsed).forEach(([prodId, bibs]) => {
            const numProdId = Number(prodId);
            if (
              !isNaN(numProdId) &&
              numProdId > 0 &&
              Array.isArray(bibs) &&
              bibs.length > 0
            ) {
              bibMap.set(numProdId, new Set(bibs));
            }
          });
        }
      } catch (error) {
        console.error("Failed to load followed bibs:", error);
      }

      // ✅ Set BOTH in the same tick so they land in one render. Users used to
      // be set before the bib read (an await in between), so the live map's
      // first load could fire with the users and no bibs yet — a fan who
      // follows by bib then saw an empty map until the next 60 s refresh
      // ([#MAP-BIB-FOLLOWS], 2026-10-26).
      setFollowedUsers(new Set(customers));
      setFollowedBibs(bibMap);
    } catch (error) {
      console.error("Failed to load follow data:", error);
    }
  }, [productAppId]);

  useEffect(() => {
    clearCache();
    loadFollowedData();
  }, [loadFollowedData]);

  const refreshFollowedUsers = useCallback(async () => {
    clearCache();
    await loadFollowedData();
  }, [loadFollowedData]);

  const isFollowed = useCallback(
    (
      productIdOrCustomerId: number | null | undefined,
      bib?: string,
      customerAppId?: number | null,
    ): boolean => {
      if (bib === undefined && customerAppId === undefined) {
        const customerId = productIdOrCustomerId;
        if (
          customerId === null ||
          customerId === undefined ||
          customerId <= 0
        ) {
          return false;
        }
        return followedUsers.has(Number(customerId));
      }

      const productId = productIdOrCustomerId as number;

      if (
        customerAppId !== null &&
        customerAppId !== undefined &&
        customerAppId > 0
      ) {
        const customerFollowed = followedUsers.has(Number(customerAppId));
        if (customerFollowed) {
          return true;
        }
      }

      if (bib && productId) {
        const bibSet = followedBibs.get(productId);
        return bibSet?.has(String(bib)) ?? false;
      }

      return false;
    },
    [followedUsers, followedBibs],
  );

  const isLoading = useCallback(
    (
      productIdOrCustomerId: number | null | undefined,
      bib?: string,
      customerAppId?: number | null,
    ): boolean => {
      if (bib === undefined && customerAppId === undefined) {
        const customerId = productIdOrCustomerId;
        if (
          customerId === null ||
          customerId === undefined ||
          customerId <= 0
        ) {
          return false;
        }
        const key = `customer:${customerId}`;
        return followingInProgress.has(key);
      }

      const productId = productIdOrCustomerId as number;
      const customerKey = customerAppId ? `customer:${customerAppId}` : null;
      const bibKey =
        bib && productId ? `product:${productId}:bib:${bib}` : null;

      return (
        (customerKey && followingInProgress.has(customerKey)) ||
        (bibKey && followingInProgress.has(bibKey)) ||
        false
      );
    },
    [followingInProgress],
  );

  const toggleFollow = useCallback(
    async (
      productIdOrCustomerId: number | null | undefined,
      bib?: string,
      customerAppId?: number | null,
    ) => {
      // Customer-only mode
      if (bib === undefined && customerAppId === undefined) {
        const customerId = productIdOrCustomerId;
        if (
          customerId === null ||
          customerId === undefined ||
          customerId <= 0
        ) {
          return;
        }

        const numericId = Number(customerId);
        const operationKey = `customer:${numericId}`;

        if (inFlightRef.current.has(operationKey) || justSettled(operationKey)) {
          return;
        }
        inFlightRef.current.add(operationKey);

        const wasFollowed = followedUsers.has(numericId);
        const willFollow = !wasFollowed;

        setFollowingInProgress((prev) => new Set(prev).add(operationKey));

        setFollowedUsers((prev) => {
          const next = new Set(prev);
          if (willFollow) {
            next.add(numericId);
          } else {
            next.delete(numericId);
          }
          return next;
        });

        try {
          if (willFollow) {
            await followUser(numericId);
            markFollowerActive();
            // markAsFollowerActive fires only on the FIRST follow ever — it's a
            // role classifier, not a counter. Without this there is no ongoing
            // follow volume at all.
            //
            // ATHLETE scope: followed by customer_app_id, so it carries across
            // EVERY event this athlete enters. Deliberately no race_name even
            // when the caller supplied one — the follow is not race-scoped, and
            // tagging it would overstate how much a given race drove permanent
            // follows. Matches lib/analytics.ts on the web.
            void analyticsService.logFollowToggle('follow', 'athlete', followParams());
            // The fan's notification moment — after a follow, not on launch.
            void maybePromptNotificationsAfterFollow();
            // Was missing here while the unfollow branch below had it, so a
            // screen wired to this callback (UserFavouriteList) reloaded after
            // an unfollow but not after a follow. The bib branch calls it on
            // both paths; this makes the customer branch match.
            onFollowSuccess?.();
            toastSuccess(
              t("follower:success.followTitle"),
              t("follower:success.followMessage"),
            );
          } else {
            await unfollowUser(numericId);
            // Unfollows were completely invisible before this.
            void analyticsService.logFollowToggle('unfollow', 'athlete', followParams());
            onFollowSuccess?.();
            toastSuccess(
              t("follower:success.unfollowTitle"),
              t("follower:success.unfollowMessage"),
            );
          }
          

          const updatedUsers = await getFollowedUsers();
          setFollowedUsers(new Set(updatedUsers));
        } catch (error) {
          console.error("Toggle follow error:", error);

          setFollowedUsers((prev) => {
            const next = new Set(prev);
            if (wasFollowed) {
              next.add(numericId);
            } else {
              next.delete(numericId);
            }
            return next;
          });

          toastError(t("follower:error.title"), t("follower:error.message"));
        } finally {
          settledAtRef.current.set(operationKey, Date.now());
          inFlightRef.current.delete(operationKey);
          setFollowingInProgress((prev) => {
            const next = new Set(prev);
            next.delete(operationKey);
            return next;
          });
        }

        return;
      }

      // Dual mode
      const productId = productIdOrCustomerId as number;

      if (!bib || !productId) {
        return;
      }

      const operationKey = customerAppId
        ? `customer:${customerAppId}`
        : `product:${productId}:bib:${bib}`;

      if (inFlightRef.current.has(operationKey) || justSettled(operationKey)) {
        return;
      }
      // Claimed BEFORE the status read below (an await) — see inFlightRef.
      inFlightRef.current.add(operationKey);

      let status: Awaited<ReturnType<typeof getFollowStatus>>;
      try {
        status = await getFollowStatus(productId, bib, customerAppId);
      } catch {
        inFlightRef.current.delete(operationKey);
        return;
      }
      const willFollow = !status.isFollowed;

      setFollowingInProgress((prev) => new Set(prev).add(operationKey));

      if (willFollow) {
        if (
          customerAppId !== null &&
          customerAppId !== undefined &&
          customerAppId > 0
        ) {
          setFollowedUsers((prev) => new Set(prev).add(Number(customerAppId)));
        } else {
          setFollowedBibs((prev) => {
            const next = new Map(prev);
            const bibSet = next.get(productId) || new Set();
            bibSet.add(String(bib));
            next.set(productId, bibSet);
            return next;
          });
        }
      } else {
        if (status.followType === "customer" && customerAppId) {
          setFollowedUsers((prev) => {
            const next = new Set(prev);
            next.delete(Number(customerAppId));
            return next;
          });
        } else if (status.followType === "bib") {
          setFollowedBibs((prev) => {
            const next = new Map(prev);
            const bibSet = next.get(productId);
            if (bibSet) {
              bibSet.delete(String(bib));
              if (bibSet.size === 0) {
                next.delete(productId);
              }
            }
            return next;
          });
        }
      }

      try {
        if (willFollow) {
          await smartFollow(productId, bib, customerAppId);
          onFollowSuccess?.();
          markFollowerActive();
          // EVENT scope: followed by bib, so it applies to this race only.
          // followParams() already carries race_name. The raw product_app_id that
          // used to ride along here was unregistered, so GA4 collected it but no
          // report could slice by it — an unqueryable machine id sitting next to
          // the human-readable name that already answers the same question.
          void analyticsService.logFollowToggle(
            'follow',
            'event',
            followParams(),
          );
          void maybePromptNotificationsAfterFollow();
          toastSuccess(
            t("follower:success.followTitle"),
            t("follower:success.followMessage"),
          );
        } else {
          await smartUnfollow(productId, bib, customerAppId);
          onFollowSuccess?.();
          void analyticsService.logFollowToggle(
            'unfollow',
            'event',
            followParams(),
          );
          toastSuccess(
            t("follower:success.unfollowTitle"),
            t("follower:success.unfollowMessage"),
          );
        }
        

        const updatedUsers = await getFollowedUsers();
        setFollowedUsers(new Set(updatedUsers));

        let updatedBibs: string[] = [];
        if (productId) {
          updatedBibs = await getFollowedBibs(productId);
          setFollowedBibs((prev) => {
            const next = new Map(prev);
            if (updatedBibs.length > 0) {
              next.set(productId, new Set(updatedBibs));
            } else {
              next.delete(productId);
            }
            return next;
          });
        }
      } catch (error) {
        console.error("Toggle follow error:", error);

        if (willFollow) {
          if (
            customerAppId !== null &&
            customerAppId !== undefined &&
            customerAppId > 0
          ) {
            setFollowedUsers((prev) => {
              const next = new Set(prev);
              next.delete(Number(customerAppId));
              return next;
            });
          } else {
            setFollowedBibs((prev) => {
              const next = new Map(prev);
              const bibSet = next.get(productId);
              if (bibSet) {
                bibSet.delete(String(bib));
                if (bibSet.size === 0) {
                  next.delete(productId);
                }
              }
              return next;
            });
          }
        } else {
          if (status.followType === "customer" && customerAppId) {
            setFollowedUsers((prev) =>
              new Set(prev).add(Number(customerAppId)),
            );
          } else if (status.followType === "bib") {
            setFollowedBibs((prev) => {
              const next = new Map(prev);
              const bibSet = next.get(productId) || new Set();
              bibSet.add(String(bib));
              next.set(productId, bibSet);
              return next;
            });
          }
        }

        toastError(t("follower:error.title"), t("follower:error.message"));
      } finally {
        settledAtRef.current.set(operationKey, Date.now());
        inFlightRef.current.delete(operationKey);
        setFollowingInProgress((prev) => {
          const next = new Set(prev);
          next.delete(operationKey);
          return next;
        });
      }
    },
    [followedUsers, followedBibs, followingInProgress, t, onFollowSuccess, followParams],
  );

  const handleFollowPress = useCallback(
    (participant: {
      customer_app_id: number | null | undefined;
      password_protected: 0 | 1;
      bib_number?: number | string | null;
    }) => {
      const { customer_app_id, password_protected, bib_number } = participant;

      const hasCustomer =
        customer_app_id !== null &&
        customer_app_id !== undefined &&
        customer_app_id > 0;

      const hasBib =
        bib_number !== null &&
        bib_number !== undefined &&
        bib_number !== "" &&
        productAppId !== undefined &&
        productAppId !== null;

      if (!hasCustomer && !hasBib) return;

      const bib = hasBib ? String(bib_number) : undefined;

      const operationKey =
        hasBib && productAppId && bib
          ? `product:${productAppId}:bib:${bib}`
          : `customer:${customer_app_id}`;

      if (followingInProgress.has(operationKey)) return;

      const executeToggle = () => {
        if (hasBib && productAppId && bib) {
          return toggleFollow(productAppId, bib, customer_app_id);
        }
        if (hasCustomer) {
          return toggleFollow(customer_app_id);
        }
      };

      const alreadyFollowed =
        hasBib && productAppId && bib
          ? isFollowed(productAppId, bib, customer_app_id)
          : hasCustomer
            ? isFollowed(customer_app_id)
            : false;
      if (alreadyFollowed) {
        executeToggle();
        return;
      }
      if (hasCustomer && password_protected === 1) {
        setPendingFollow({
          customerAppId: customer_app_id,
          productAppId: hasBib ? productAppId : undefined,
          bib,
        });
        setPasswordError("");
        setPasswordModalVisible(true);
        return;
      }
      executeToggle();
    },
    [isFollowed, toggleFollow, productAppId, followingInProgress],
  );

  const handlePasswordSubmit = useCallback(
    async (password: string) => {
      const trimmedPassword = password.trim();

      if (!trimmedPassword) {
        setPasswordError(t("follower:error.passwordRequired"));
        return;
      }

      if (!pendingFollow?.customerAppId) return;
      // See submittingRef: the second tap of a double tap stops here.
      if (submittingRef.current) return;
      submittingRef.current = true;
      const sheetGen = passwordSheetGenRef.current;
      // The sheet was closed while this ran: its result is nobody's any more.
      const sheetClosed = () => sheetGen !== passwordSheetGenRef.current;

      const currentFollow = pendingFollow;

      try {
        setIsVerifying(true);
        setPasswordError("");

        const verified = await followService.verifyTrackingPassword(
          currentFollow.customerAppId,
          trimmedPassword,
        );

        // Dismissed during the check: the user said no — do not follow.
        if (sheetClosed()) return;

        if (!verified) {
          setPasswordError(t("follower:error.wrongPassword"));
          return;
        }
        const executeToggle = async () => {
          if (currentFollow.bib && currentFollow.productAppId) {
            return toggleFollow(
              currentFollow.productAppId,
              currentFollow.bib,
              currentFollow.customerAppId,
            );
          }
          return toggleFollow(currentFollow.customerAppId);
        };

        await executeToggle();
        
        setPasswordModalVisible(false);
        setPendingFollow(null);
      } catch (error: any) {
        if (sheetClosed()) return;
        const code = error?.message;
        if (code === "wrong_password") {
          setPasswordError(t("follower:error.wrongPassword"));
        } else if (code === "too_many_attempts") {
          // Locked for this runner for 15 min (cyber audit item 11).
          setPasswordError(t("follower:error.tooManyAttempts"));
        } else if (code === "password_not_configured") {
          setPasswordModalVisible(false);
          toastError(t("follower:error.passwordNotConfigured"));
        } else {
          setPasswordError(t("follower:error.generic"));
        }
      } finally {
        // A closed sheet already released both (handlePasswordModalClose); a
        // NEW sheet's submit may be running by now — leave its state alone.
        if (!sheetClosed()) {
          submittingRef.current = false;
          setIsVerifying(false);
        }
      }
    },
    [
      pendingFollow,
      toggleFollow,
      t,
      setIsVerifying,
      setPasswordError,
      setPasswordModalVisible,
    ],
  );

  const handlePasswordModalClose = useCallback(() => {
    // Disowns a verification still in flight (see passwordSheetGenRef) and
    // frees the submit guard: fetch has no timeout, so a hung check must not
    // block the next sheet's Submit for the rest of the visit.
    passwordSheetGenRef.current++;
    submittingRef.current = false;
    setIsVerifying(false);
    setPasswordModalVisible(false);
    setPendingFollow(null);
    setPasswordError("");
  }, []);

  return {
    followedUsers,
    followedBibs,
    followingInProgress,
    isFollowed: isFollowed as any,
    isLoading: isLoading as any,
    toggleFollow: toggleFollow as any,
    refreshFollowedUsers,
    passwordModalVisible,
    isVerifying,
    passwordError,
    handleFollowPress,
    handlePasswordSubmit,
    handlePasswordModalClose,
  };
}