// services/followService.ts  ← create this new file

import { API_CONFIG, getApiEndpoint } from "../constants/config";
import { tokenService } from "./tokenService";
import { trackingGrantStore } from "./trackingGrantStore";
import { notifyUnauthorized } from "./sessionExpiry";
import { fetchWithTimeout } from "../utils/fetchWithTimeout";

interface VerifyPasswordResponse {
  success: boolean;
  // grant / grant_expires: only with the server's LIVIO_TRACKING_GRANT switch
  // on (cyber audit item 11) - absent today, and then nothing changes here.
  data: { verified: 1; grant?: string; grant_expires?: number };
  error: string | null;
}

export type VerifyPasswordError =
  | "wrong_password"
  | "password_required"
  | "password_not_configured"
  // 5 wrong passwords for this runner in 15 min (switch on only)
  | "too_many_attempts"
  | "unknown_error";

class FollowService {
  async verifyTrackingPassword(
    customerAppId: number,
    password: string,
  ): Promise<boolean> {
    try {
      const token = await tokenService.getToken();

      const response = await fetchWithTimeout(
        getApiEndpoint(API_CONFIG.ENDPOINTS.VERIFY_TRACKING_PASSWORD),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            customer_app_id: customerAppId,
            password: password.trim(),
          }),
        },
        API_CONFIG.TIMEOUT,
      );

      // fetch, not apiClient: report the 401 here (cyber audit item 13).
      if (response.status === 401) notifyUnauthorized(token);

      let json: VerifyPasswordResponse | null = null;

      try {
        json = await response.json();
      } catch {
        throw new Error("invalid_response");
      }

      // Never log the answer: it carries the grant.
      if (!json?.success) {
        if (json?.error === 'password_not_configured') await trackingGrantStore.markNoPassword(customerAppId);
        throw new Error(
          (json?.error as VerifyPasswordError) || "unknown_error",
        );
      }

      const verified = Boolean(json.data?.verified === 1);
      // ✅ Keep the live-map grant for this runner (item 11); none = no-op.
      if (verified) await trackingGrantStore.saveFromVerify(customerAppId, json.data);
      return verified;
    } catch (error: any) {
      if (__DEV__) {
        console.error("❌ Verify error:", error.message);
      }
      throw error;
    }
  }
}

export const followService = new FollowService();
