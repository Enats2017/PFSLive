import React, { useState, useCallback, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  Alert,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { AppHeader } from '../../components/common/AppHeader';
import { Button } from '../../components/ui';
import FloatingLabelInput from '../../components/FloatingLabelInput';
import DeviceTransferModal from '../../components/DeviceTransferModal';
import { authService } from '../../services/authService';
import { validateLoginForm } from '../../services/validation/authValidation';
import { commonStyles } from '../../styles/common.styles';
import { loginStyles } from '../../styles/login.styles';
import { LoginScreenProps } from '../../types/navigation';
import { toastSuccess, toastError } from '../../../utils/toast';
import { useAuthForm } from '../../hooks/useAuthForm';
import { usePendingRegistration } from '../../hooks/usePendingRegistration';
import { useAuth } from '../../context/AuthContext';
import { useDimensions } from '../../hooks/useDimensions';
import { useLandscapeSidePadding } from '../../hooks/useLandscapeSidePadding';
import { analyticsService } from '../../services/analyticsService';
import { tryBeginSubmit, endSubmit } from '../../services/authFlowGuards';
import { pendingOtpService } from '../../services/pendingOtpService';

const INITIAL_FORM_DATA = {
  email: '',
  password: '',
};

const LoginScreen: React.FC<LoginScreenProps> = ({ navigation }) => {
  const { t } = useTranslation(['login', 'common']);
  const { login } = useAuth(); // ✅ get login() from context
  const { width, height } = useDimensions();
  const insets = useSafeAreaInsets(); 
  const isGestureNav = insets.bottom > 0;
  // ✅ A real boolean — `width` alone was always truthy. Edges are unchanged in
  // effect (portrait has no side/bottom inset where the two branches differ).
  const isLandscape = width > height;
  // ✅ Notch clearance in landscape, where edges fall back to ['bottom'].
  const sidePadding = useLandscapeSidePadding();

  const { formData, errors, setField, setErrors, clearAllErrors } =
    useAuthForm(INITIAL_FORM_DATA);
  const { handleAfterAuth } = usePendingRegistration(navigation);

  const [loading, setLoading] = useState(false);

  // ✅ Device transfer. Offered when login comes back `device_not_allowed`,
  // i.e. the account is bound to a different phone. The password stays in
  // formData and is handed straight to requestDeviceChange — it is never
  // persisted and never put into navigation params, which are serializable.
  const [deviceModalVisible, setDeviceModalVisible] = useState(false);
  const [deviceRequestLoading, setDeviceRequestLoading] = useState(false);

  // ✅ One request at a time (audit 2026-11-26, finding 1). `loading` disables
  // the button only after the re-render, so two taps in the same frame both got
  // through: two logins, two tokens, and the server revokes the older one. A ref
  // flipped synchronously cannot be passed twice (same fix as tryBeginPurchase).
  const submittingRef = useRef(false);
  const transferRef = useRef(false);

  const handleLogin = useCallback(async () => {
    if (!tryBeginSubmit(submittingRef)) return;
    clearAllErrors();

    const validationErrors = validateLoginForm(
      { email: formData.email, password: formData.password },
      t
    );

    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      const firstError = Object.values(validationErrors)[0];
      if (firstError) toastError(t('login:errors.validationFailed'), firstError);
      endSubmit(submittingRef);
      return;
    }

    setLoading(true);

    try {
      const response = await authService.login(
        formData.email.trim().toLowerCase(),
        formData.password
      );

      // ✅ Overtaken by a newer token request: its token was not saved, so this
      // response must not log in or navigate (the newer one does that).
      if (response.superseded) return;

      if (response.success) {
        toastSuccess(t('login:success'), t('login:welcomeBack'));
        // GA4 recommended event — fires only on a confirmed successful login.
        void analyticsService.logLogin('password');
        const customerId = response.data?.customer?.customer_app_id;
        login(customerId ? String(customerId) : ''); // ✅ flip isLoggedIn → auth screens unmount, protected screens mount
        await handleAfterAuth();
      }
    } catch (error: any) {
      const data = error.response?.data;
      const errorCode = data?.error || 'unknown_error';

      switch (errorCode) {
        case 'email_invalid':
          setErrors({ email: t('login:errors.emailInvalid') });
          toastError(t('login:errors.emailInvalidTitle'), t('login:errors.emailInvalid'));
          break;
        case 'password_required':
          setErrors({ password: t('login:errors.passwordRequired') });
          toastError(t('login:errors.passwordRequiredTitle'), t('login:errors.passwordRequired'));
          break;
        case 'invalid_credentials':
          setErrors({ password: t('login:errors.invalidCredentials') });
          toastError(t('login:errors.invalidCredentialsTitle'), t('login:errors.invalidCredentials'));
          break;
        case 'email_not_verified': {
          // ✅ Registered in this app but the code was never entered (app killed
          // on the OTP screen, or left it): reopen the code screen for that
          // registration instead of a dead end (audit 2026-11-26, finding 3).
          // The server keeps the token until a new registration replaces it,
          // and Resend works on it, so an expired code is not a problem.
          // Since 2026-12-11 the server also cancels it when another account
          // takes this sign-up's phone (login / register / device change); the
          // OTP screen then answers verification_token_invalid and clears the
          // stored entry on verify AND resend, so this resume cannot loop.
          const email = formData.email.trim().toLowerCase();
          const pending = await pendingOtpService.getFor(email);
          // ✅ Alert, not a toast (layout audit 2026-11-26): the toast shows 2
          // message lines and these texts take 3-12 at 320-393pt (fr / nl, larger
          // text) - the instructions were cut with "…" in portrait and landscape.
          if (pending) {
            Alert.alert(t('login:errors.emailNotVerifiedTitle'), t('login:errors.emailNotVerifiedResume'));
            navigation.navigate('OTPVerificationScreen', {
              email,
              verification_token: pending.verification_token,
              purpose: 'registration',
            });
          } else {
            Alert.alert(t('login:errors.emailNotVerifiedTitle'), t('login:errors.emailNotVerified'));
          }
          break;
        }
        case 'account_disabled':
          toastError(t('login:errors.accountDisabledTitle'), t('login:errors.accountDisabled'));
          break;
        case 'device_not_allowed':
          // Was a dead-end toast telling the user to email support. The
          // password has already been verified server-side to reach this
          // error, so offer the transfer instead of ending the journey here.
          setDeviceModalVisible(true);
          break;
        case 'device_already_registered':
          // This phone belongs to a different account, so the transfer flow
          // cannot help — it would be refused for the same reason. Say so
          // directly rather than opening a modal that leads nowhere.
          toastError(
            t('login:deviceTransfer.errors.deviceTakenTitle'),
            t('login:deviceTransfer.errors.deviceTaken'),
          );
          break;
        case 'token_failed':
          toastError(t('login:errors.tokenFailedTitle'), t('login:errors.tokenFailed'));
          break;
        case 'account_not_found':
          setErrors({ email: t('login:errors.accountNotFound') });
          toastError(t('login:errors.accountNotFoundTitle'), t('login:errors.accountNotFound'));
          break;
        // 5 wrong passwords for this email in 15 min (login_api.php login_limit)
        case 'too_many_attempts':
          setErrors({ password: t('login:errors.tooManyAttempts') });
          toastError(t('login:errors.tooManyAttemptsTitle'), t('login:errors.tooManyAttempts'));
          break;
        default:
          if (error.request && !error.response) {
            toastError(t('login:errors.noConnectionTitle'), t('login:errors.noConnection'));
          } else {
            toastError(t('login:errors.genericErrorTitle'), t('login:errors.genericError'));
          }
          break;
      }
    } finally {
      setLoading(false);
      endSubmit(submittingRef);
    }
  }, [formData, clearAllErrors, setErrors, handleAfterAuth, login, t, navigation]);

  const handleDeviceTransfer = useCallback(async () => {
    // ✅ Same one-at-a-time gate: a second request would only bounce off the
    // server's cooldown and close the modal with a misleading error toast.
    if (!tryBeginSubmit(transferRef)) return;
    setDeviceRequestLoading(true);

    try {
      const email = formData.email.trim().toLowerCase();
      const response = await authService.requestDeviceChange(email, formData.password);

      if (response.success && response.data?.verification_token) {
        setDeviceModalVisible(false);
        void analyticsService.logAuthStep('device_change_requested');

        navigation.navigate('OTPVerificationScreen', {
          email,
          verification_token: response.data.verification_token,
          purpose: 'device_change',
        });
      }
    } catch (error: any) {
      const data = error.response?.data;
      const errorCode = data?.error || 'unknown_error';

      void analyticsService.logAuthStep('device_change_failed', errorCode);
      setDeviceModalVisible(false);

      switch (errorCode) {
        case 'device_change_cooldown':
          toastError(
            t('login:deviceTransfer.errors.cooldownTitle'),
            t('login:deviceTransfer.errors.cooldown', {
              days: data?.data?.retry_after_days ?? 30,
            }),
          );
          break;
        case 'device_change_too_many_requests':
        case 'device_change_too_soon':
          toastError(
            t('login:deviceTransfer.errors.tooManyRequestsTitle'),
            t('login:deviceTransfer.errors.tooManyRequests'),
          );
          break;
        case 'device_already_registered':
          toastError(
            t('login:deviceTransfer.errors.deviceTakenTitle'),
            t('login:deviceTransfer.errors.deviceTaken'),
          );
          break;
        case 'device_change_recent_password_reset':
          toastError(
            t('login:deviceTransfer.errors.recentPasswordResetTitle'),
            t('login:deviceTransfer.errors.recentPasswordReset'),
          );
          break;
        case 'device_change_not_needed':
          toastError(
            t('login:deviceTransfer.errors.notNeededTitle'),
            t('login:deviceTransfer.errors.notNeeded'),
          );
          break;
        case 'device_id_invalid':
        case 'device_id_required':
          toastError(
            t('login:deviceTransfer.errors.deviceIdTitle'),
            t('login:deviceTransfer.errors.deviceId'),
          );
          break;
        case 'invalid_credentials':
          setErrors({ password: t('login:errors.invalidCredentials') });
          toastError(
            t('login:errors.invalidCredentialsTitle'),
            t('login:errors.invalidCredentials'),
          );
          break;
        // Shares the login's wrong-password lockout (device_change_request_api.php)
        case 'too_many_attempts':
          setErrors({ password: t('login:errors.tooManyAttempts') });
          toastError(
            t('login:errors.tooManyAttemptsTitle'),
            t('login:errors.tooManyAttempts'),
          );
          break;
        default:
          if (error.request && !error.response) {
            toastError(t('login:errors.noConnectionTitle'), t('login:errors.noConnection'));
          } else {
            toastError(t('login:errors.genericErrorTitle'), t('login:errors.genericError'));
          }
          break;
      }
    } finally {
      setDeviceRequestLoading(false);
      endSubmit(transferRef);
    }
  }, [formData, navigation, setErrors, t]);

  return (
    <SafeAreaView style={commonStyles.container} edges={isLandscape && !isGestureNav ? ['left','right'] : ['bottom']}>
      <AppHeader title={t('common:band.login')} showLogo={true} showBack />

      <KeyboardAvoidingView
        style={[{ flex: 1 }, sidePadding]}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        // ✅ 0, not 80: RN's KAV uses its onLayout frame (relative to the parent,
        // which starts at the screen top — headerShown is false), so frame.y
        // already includes AppHeader. 80 lifted the form a further 80pt above
        // the keyboard (landscape: almost no form left while typing).
        keyboardVerticalOffset={0}
      >
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ flexGrow: 1, paddingBottom: 40 }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <View style={loginStyles.inner}>
            <View style={loginStyles.headerSection}>
              <Text style={loginStyles.title}>{t('login:title')}</Text>
              <Text style={loginStyles.subtitle}>{t('login:subtitle')}</Text>
            </View>

            <View style={loginStyles.formSection}>
              <FloatingLabelInput
                label={t('login:email')}
                value={formData.email}
                onChangeText={(value) => setField('email', value)}
                iconName="mail-outline"
                keyboardType="email-address"
                autoCapitalize="none"
                required
                editable={!loading}
                error={!!errors.email}
                errorMessage={errors.email}
              />

              <FloatingLabelInput
                label={t('login:password')}
                value={formData.password}
                onChangeText={(value) => setField('password', value)}
                iconName="lock-closed-outline"
                isPassword
                required
                editable={!loading}
                error={!!errors.password}
                errorMessage={errors.password}
              />

              <TouchableOpacity
                style={loginStyles.forgotButton}
                activeOpacity={0.7}
                onPress={() => navigation.navigate('ForgotPassword')}
                disabled={loading}
              >
                <Text style={loginStyles.forgotText}>{t('login:forgotPassword')}</Text>
              </TouchableOpacity>

              <Button
                label={t('login:loginButton')}
                onPress={handleLogin}
                loading={loading}
              />

              <View style={loginStyles.divider}>
                <View style={loginStyles.dividerLine} />
                <Text style={loginStyles.dividerText}>{t('login:or')}</Text>
                <View style={loginStyles.dividerLine} />
              </View>

              <TouchableOpacity
                style={loginStyles.registerButton}
                onPress={() => navigation.navigate('RegisterScreen')}
                activeOpacity={0.8}
                disabled={loading}
              >
                <Text style={loginStyles.registerText}>
                  {t('login:createAccount')}
                </Text>
              </TouchableOpacity>

              {/* 03_Login.png: most of the app works signed out — say so. */}
              <Text style={loginStyles.accountNote}>
                {t('login:noAccountNote')}
              </Text>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <DeviceTransferModal
        visible={deviceModalVisible}
        email={formData.email.trim().toLowerCase()}
        loading={deviceRequestLoading}
        onConfirm={handleDeviceTransfer}
        onClose={() => setDeviceModalVisible(false)}
      />
    </SafeAreaView>
  );
};

export default LoginScreen;