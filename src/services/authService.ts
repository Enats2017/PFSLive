import axios from "axios";
import { Platform } from "react-native";
import { API_CONFIG, getApiEndpoint, getDeviceId } from "../constants/config";
import { tokenService } from "./tokenService";
import { getCurrentLanguageId } from "../i18n";
import { tokenIssueGate } from "./authFlowGuards";
import { markSessionEnded } from "./sessionExpiry";

// ✅ TYPES
export interface LoginRequest {
  email: string;
  password: string;
}

export interface RegisterRequest {
  firstname: string;
  lastname: string;
  email: string;
  password: string;
  country_id: string;
  city: string;
  dob: string;
  gender: string;
  profileImage?: string;
  // ✅ Parent/guardian consent, required by the backend when dob puts the person
  // at 13 to 17. Optional here because it is irrelevant for an adult and for
  // anyone who left the date blank, which is allowed.
  parent_consent?: boolean;
  parent_email?: string;
}

export interface Customer {
  customer_app_id: number;
  firstname: string;
  lastname: string;
  email: string;
  city: string;
  country: string;
  country_id: number;
  dob: string;
  gender: string;
  profile_picture: string;
}

export interface AuthResponse {
  success: boolean;
  error?: string;
  fields?: string[];
  // ✅ Client-side only: a newer token-issuing request overtook this one, so its
  // token was revoked server-side and was NOT saved. Callers must not log in on it.
  superseded?: boolean;
  data?: {
    token?: string;
    email?: string;
    message?: string;
    verification_token?: string;
    customer?: Customer;
  };
}

export interface ForgotPasswordResponse {
  success: boolean;
  error?: string | null;
  data?: {
    action: string; // 'otp_sent'
    verification_token?: string;
  };
}

export interface DeviceChangeRequestResponse {
  success: boolean;
  error?: string | null;
  data?: {
    action: string; // 'otp_sent'
    verification_token?: string;
    // ✅ Present on the `device_change_cooldown` error so the screen can say
    // when they can try again instead of just "contact support".
    retry_after_days?: number;
  };
}

export interface ResetPasswordResponse {
  success: boolean;
  error?: string | null;
  data?: {
    action: string; // 'password_reset'
  };
}

// ✅ CONSTANTS
const I_AGREE_VALUE = "1";

// ✅ HELPER FUNCTIONS
const getImageMimeType = (filename: string): string => {
  const extension = filename.split(".").pop()?.toLowerCase() ?? "jpg";
  return extension === "png" ? "image/png" : "image/jpeg";
};

const buildRegisterFormData = async (
  data: RegisterRequest,
): Promise<FormData> => {
  const deviceId = await getDeviceId();
  const languageId = getCurrentLanguageId();

  const formData = new FormData();
  formData.append("firstname", data.firstname.trim());
  formData.append("lastname", data.lastname.trim());
  formData.append("email", data.email.trim().toLowerCase());
  formData.append("password", data.password);
  formData.append("country_id", data.country_id);
  formData.append("city", data.city.trim());
  // edit-profile form build — always send dob so an empty value clears it
  formData.append('dob', data.dob ?? '');
  formData.append("language_id", String(languageId));
  formData.append("gender", data.gender.toLowerCase());
  formData.append("i_agree", I_AGREE_VALUE);
  // ✅ Parent/guardian consent. Sent as an explicit "1" or "0" rather than being
  // omitted when false, so the backend logs a deliberate "no" instead of an
  // absent field. It treats "0" as NOT consent, so an unticked box is honest
  // either way — but explicit is easier to reason about from the API log.
  formData.append("parent_consent", data.parent_consent ? "1" : "0");
  if (data.parent_email && data.parent_email.trim()) {
    formData.append("parent_email", data.parent_email.trim());
  }
  formData.append("device_id", deviceId);
  // OS the account was created on. Platform.OS is 'ios' | 'android' in RN;
  // on web it can be 'web' — the backend clamps to an allowed set and defaults
  // to 'android' for anything unexpected, matching the column default.
  formData.append("platform", Platform.OS);

  // Attach profile picture if provided
  if (data.profileImage) {
    const filename = data.profileImage.split("/").pop() ?? "profile.jpg";
    const mimeType = getImageMimeType(filename);

    formData.append("profile_picture", {
      uri: data.profileImage,
      name: filename,
      type: mimeType,
    } as any);
  }

  return formData;
};

// ✅ AUTH SERVICE
export const authService = {
  /**
   * Login user
   */
  async login(email: string, password: string): Promise<AuthResponse> {
    // ✅ Ticket taken BEFORE the request goes out (audit 2026-11-26, finding 1).
    // The server keeps one token per account and revokes the older one on every
    // login, so only the newest request's token is alive. Two logins racing could
    // otherwise answer out of order and leave the revoked token stored.
    const ticket = tokenIssueGate.begin();
    try {
      const deviceId = await getDeviceId();
      const headers = await API_CONFIG.getHeaders();

      const requestBody = {
        email: email.trim().toLowerCase(),
        password,
        device_id: deviceId,
        platform: Platform.OS,
      };

      if (API_CONFIG.DEBUG) {
        console.log("📤 Login request:", {
          email: requestBody.email,
          device_id: deviceId,
        });
      }

      const response = await axios.post<AuthResponse>(
        getApiEndpoint(API_CONFIG.ENDPOINTS.LOGIN),
        requestBody,
        {
          headers,
          timeout: API_CONFIG.TIMEOUT,
        },
      );

      if (response.data.success && response.data.data?.token
          && !tokenIssueGate.isLatest(ticket)) {
        // A newer login (or OTP verify) is in flight or already saved its token,
        // which revoked this one server-side. Never store it.
        if (API_CONFIG.DEBUG) console.log("⏭️ Login response superseded, token not saved");
        return { ...response.data, superseded: true };
      }

      if (response.data.success && response.data.data?.token) {
        await tokenService.saveToken(response.data.data.token);
        await tokenService.saveCustomerId(
          response.data.data?.customer?.customer_app_id ?? 0,
        );

        if (API_CONFIG.DEBUG) {
          console.log("✅ Login successful, token saved");
        }
      }

      return response.data;
    } catch (error) {
      if (API_CONFIG.DEBUG) {
        console.error("❌ Login error:", error);
      }
      throw error;
    }
  },

  /**
   * Step 1 of a device transfer.
   *
   * Called straight after login fails with `device_not_allowed`, using the
   * credentials the user has already typed — the server only reaches that error
   * after the password has passed, so re-asking for it would be pointless
   * friction. The password is passed through in memory and never stored or put
   * into navigation params.
   *
   * On success the server has emailed a 6-digit code; step 2 is
   * otpService.verify with purpose 'device_change'.
   */
  async requestDeviceChange(
    email: string,
    password: string,
  ): Promise<DeviceChangeRequestResponse> {
    try {
      const deviceId = await getDeviceId();
      const headers = await API_CONFIG.getHeaders();

      const requestBody = {
        email: email.trim().toLowerCase(),
        password,
        device_id: deviceId,
        platform: Platform.OS,
      };

      if (API_CONFIG.DEBUG) {
        console.log("📤 Device change request:", {
          email: requestBody.email,
          device_id: deviceId,
        });
      }

      const response = await axios.post<DeviceChangeRequestResponse>(
        getApiEndpoint(API_CONFIG.ENDPOINTS.DEVICE_CHANGE_REQUEST),
        requestBody,
        {
          headers,
          timeout: API_CONFIG.TIMEOUT,
        },
      );

      if (API_CONFIG.DEBUG) {
        console.log("✅ Device change OTP sent");
      }

      return response.data;
    } catch (error) {
      if (API_CONFIG.DEBUG) {
        console.error("❌ Device change request error:", error);
      }
      throw error;
    }
  },

  /**
   * Register new user
   */
  async register(data: RegisterRequest): Promise<AuthResponse> {
    try {
      const formData = await buildRegisterFormData(data);

      if (API_CONFIG.DEBUG) {
        console.log("📤 Register request:", {
          firstname: data.firstname,
          lastname: data.lastname,
          email: data.email,
          country_id: data.country_id,
          city: data.city,
          dob: data.dob,
          gender: data.gender,
          parent_consent: data.parent_consent ? "1" : "0",
          hasProfileImage: !!data.profileImage,
        });
      }

      const headers = {
        "Content-Type": "multipart/form-data",
      };

      const response = await axios.post<AuthResponse>(
        getApiEndpoint(API_CONFIG.ENDPOINTS.REGISTER),
        formData,
        {
          headers,
          timeout: API_CONFIG.TIMEOUT,
        },
      );

      if (API_CONFIG.DEBUG) {
        console.log("✅ Register response:", {
          success: response.data.success,
          hasVerificationToken: !!response.data.data?.verification_token,
        });
      }

      return response.data;
    } catch (error) {
      if (API_CONFIG.DEBUG) {
        console.error("❌ Register error:", error);
      }
      throw error;
    }
  },

  /**
   * Logout user
   *
   * ✅ The server revokes this phone's token first (logout_api.php, cyber audit
   * item 13), best effort: offline, a timeout or an already dead token (401)
   * still logs out locally. markSessionEnded first, so that 401 is not taken
   * for a session expiry (sessionExpiry.ts). Callers still call AuthContext
   * logout() afterwards, as every logout does.
   */
  async logout(): Promise<void> {
    try {
      const token = await tokenService.getToken().catch(() => null);
      if (token) {
        markSessionEnded(token);
        // Hard 6 s ceiling: axios's timeout misses a half-open socket, and the
        // local logout must never wait on the network.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            axios.post(
              getApiEndpoint(API_CONFIG.ENDPOINTS.LOGOUT),
              {},
              {
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${token}`,
                },
                timeout: 5000,
              },
            ),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("logout_timeout")), 6000);
            }),
          ]);
        } catch (error) {
          if (API_CONFIG.DEBUG) console.log("⚠️ logout_api failed, logging out locally anyway");
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      await tokenService.removeToken();
      if (API_CONFIG.DEBUG) {
        console.log("✅ Logout successful");
      }
    } catch (error) {
      if (API_CONFIG.DEBUG) {
        console.error("❌ Logout error:", error);
      }
    }
  },

  async forgotPassword(email: string): Promise<ForgotPasswordResponse> {
    try {
      const headers = await API_CONFIG.getHeaders();
      const requestBody = {
        email: email.trim().toLowerCase(),
      };
      if (API_CONFIG.DEBUG) {
        console.log("📤 Forgot password request:", requestBody);
      }
      const response = await axios.post<ForgotPasswordResponse>(
        getApiEndpoint(API_CONFIG.ENDPOINTS.FORGOT_PASSWORD),
        requestBody,
        {
          headers,
          timeout: API_CONFIG.TIMEOUT,
        },
      );

      if (API_CONFIG.DEBUG) {
        console.log("📥 Forgot password response:", response.data);
      }

      return response.data;
    } catch (error: any) {
      if (API_CONFIG.DEBUG) {
        console.log(
          "❌ Forgot password error:",
          JSON.stringify(error.response?.data),
        );
      }
      throw error;
    }
  },

  async resetPassword(
    passwordResetToken: string,
    password: string,
    confirmPassword: string,
  ): Promise<ResetPasswordResponse> {
    try {
      const headers = await API_CONFIG.getHeaders();

      const requestBody = {
        password_reset_token: passwordResetToken,
        password: password,
        confirm_password: confirmPassword,
      };

      if (API_CONFIG.DEBUG) {
        console.log("📤 Reset password request:", {
          password_reset_token: passwordResetToken,
        });
      }

      const response = await axios.post<ResetPasswordResponse>(
        getApiEndpoint(API_CONFIG.ENDPOINTS.RESET_PASSWORD),
        requestBody,
        {
          headers,
          timeout: API_CONFIG.TIMEOUT,
        },
      );

      if (API_CONFIG.DEBUG) {
        console.log("📥 Reset password response:", response.data);
      }

      return response.data;
    } catch (error: any) {
      if (API_CONFIG.DEBUG) {
        console.log(
          "❌ Reset password error:",
          JSON.stringify(error.response?.data),
        );
      }
      throw error;
    }
  },

  /**
   * Check if user is authenticated
   */
  async isAuthenticated(): Promise<boolean> {
    return await tokenService.isAuthenticated();
  },
};
