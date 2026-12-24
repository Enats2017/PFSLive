import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform
} from 'react-native';
import { Image } from 'expo-image';
import { SafeAreaView } from 'react-native-safe-area-context'
import * as ImagePicker from 'expo-image-picker'
import Ionicons from '@expo/vector-icons/Ionicons'
import { useTranslation } from 'react-i18next'
import FloatingLabelInput from '../../components/FloatingLabelInput'
import CountrySelector from '../../components/CountrySelector'
import { commonStyles, palette, space } from '../../styles/common.styles'
import { useDimensions } from '../../hooks/useDimensions'
import { useLandscapeSidePadding, useSafeAreaEdges } from '../../hooks/useLandscapeSidePadding'
import NoticeCard from '../../components/NoticeCard'
import { ANALYTICS_SCREENS } from '../../constants/analyticsScreens'
import { EMAIL_REGEX, useEditProfile } from '../../hooks/Useeditprofile'
import { currentPasswordErrorCode, EditProfileFailure, profileDraftDiff, pendingVerifyFailedOnField } from '../../services/authFlowGuards'
import { profileDraftService } from '../../services/profileDraftService'
import { needsParentConsent } from '../../services/validation/authValidation'
import { fetchProfileApi } from '../../services/profileServices'
import { tokenService } from '../../services/tokenService'
import { AppHeader } from '../../components/common/AppHeader'
import ErrorScreen from '../../components/ErrorScreen'
import { useScreenError } from '../../hooks/useApiError'
import { useSessionExpired } from '../../hooks/useSessionExpired'
import { profileStyles } from '../../styles/Profile.styles'
import { toastSuccess, toastError } from '../../../utils/toast'
import { API_CONFIG } from '../../constants/config'
import { useNavigation } from '@react-navigation/native'
import { saveLanguage, getLanguageCodeFromId } from '../../i18n';
import { useLanguageStore } from '../../store/useLanguageStore';
import EmailChangeConfirmModal from '../../components/EmailChangeConfirmModal'

const GENDER_VALUES = [
    'male',
    'female',
    'other',
    'prefer_not_to_say'
] as const

const EditProfileScreen = () => {
    const { t } = useTranslation(['profile', 'common', 'errorScreen'])
    // ✅ Notch clearance for the body in landscape (edges are ['bottom'] here).
    const sidePadding = useLandscapeSidePadding()
    const safeEdges = useSafeAreaEdges();   // + Android 3-button landscape sides
    // ✅ Same rule as RegisterScreen: the paired rows leave ~134pt per field at
    // 320pt, too narrow for fr/nl labels beside the icons — stack them below
    // 360pt or with iOS Larger Text.
    const { width: winWidth, fontScale } = useDimensions()
    const stackPairs = winWidth < 360 || (fontScale ?? 1) >= 1.2
    const pairRowStyle = stackPairs ? undefined : profileStyles.fieldRow
    const pairHalfStyle = stackPairs ? undefined : profileStyles.fieldHalf
    const [profileLoading, setProfileLoading] = useState(true)
    const { error: profileError, isAuthError, handleApiError, clearError } = useScreenError()
    const handleSessionExpired = useSessionExpired()
    const [profile, setProfile] = useState<Awaited<ReturnType<typeof fetchProfileApi>> | null>(null)
    const [showEmailConfirm, setShowEmailConfirm] = useState(false)
    const [pendingBusy, setPendingBusy] = useState(false)

    // ✅ Language options — id matches API expectation
    const LANGUAGE_OPTIONS = [
        { label: t('profile:languages.english'), value: 1 },
        { label: t('profile:languages.dutch'),   value: 2 },
        { label: t('profile:languages.french'),  value: 3 },
    ]

    const navigation = useNavigation<any>()

    const genderOptions = GENDER_VALUES.map((value) => ({
        label: t(`profile:gender.${value}`),
        value
    }))

    // ✅ Errors go through useScreenError + ErrorScreen, not raw text. The old
    //    catch printed e.message, which is the bare API code — a deleted account
    //    showed "account_not_found" with no way out. fetchProfileApi maps that
    //    code to session_expired, so isAuthError offers Log In (useSessionExpired
    //    clears the stored token and resets to LoginScreen).
    //    Stays async: the pending-email confirm/cancel handlers await it.
    //    No setProfileLoading(true) here: handleApiError changes with the
    //    language, so this re-runs after a language save (as the old [t] effect
    //    did) and must refetch quietly, without swapping the form for a spinner
    //    while handleSave is still navigating. Only the retry button shows it.
    // The waiting address was cancelled here: hide its card without a reload,
    // which would put the saved profile over the typed edits.
    const [pendingCancelled, setPendingCancelled] = useState(false)
    const loadProfile = useCallback(async () => {
        clearError()
        try {
            setProfile(await fetchProfileApi())
            setPendingCancelled(false)
        } catch (e) {
            handleApiError(e)
        }
    }, [clearError, handleApiError])

    useEffect(() => {
        loadProfile().finally(() => setProfileLoading(false))
    }, [loadProfile])

    const {
        form, setField,
        handleCountrySelect,
        errors,
        loading, success, emailChanged,
        picture, setPicture,
        removePicture, setRemovePicture,
        submit,
        baseline, applyDraft,
    } = useEditProfile(profile)

    // ✅ UNSAVED CHANGES SURVIVE A LOGOUT (re-audit A11). HomeScreen logs out
    // when the server rejects the token, and that removes this screen by
    // conditional rendering - no beforeRemove, no chance to save. So the changed
    // fields are kept on disk while they differ from the loaded profile, and
    // offered back the next time this screen opens for the same account. Saving
    // or leaving on purpose (Back) discards the draft.
    const draftOffRef = useRef(false)
    const draftRestoredRef = useRef(false)
    const [customerIdForDraft, setCustomerIdForDraft] = useState<number | null>(null)
    const [draftChecked, setDraftChecked] = useState(false)

    useEffect(() => {
        void tokenService.getCustomerId().then(setCustomerIdForDraft)
    }, [])

    useEffect(() => {
        if (!baseline || !customerIdForDraft || draftRestoredRef.current) return
        draftRestoredRef.current = true
        void profileDraftService.getFor(customerIdForDraft).then((values) => {
            if (values && !draftOffRef.current) {
                applyDraft(values as any)
                toastSuccess(t('profile:messages.draft_restored_title'), t('profile:messages.draft_restored'))
            }
            // Only now may the writer below run - earlier it would clear the
            // stored draft before it was read.
            setDraftChecked(true)
        })
    }, [baseline, customerIdForDraft, applyDraft, t])

    useEffect(() => {
        if (!baseline || !customerIdForDraft || !draftChecked || draftOffRef.current) return
        const timer = setTimeout(() => {
            if (draftOffRef.current) return
            const diff = profileDraftDiff(form as any, baseline as any)
            if (diff) void profileDraftService.save(customerIdForDraft, diff)
            else void profileDraftService.clear()
        }, 400)
        return () => clearTimeout(timer)
    }, [form, baseline, customerIdForDraft, draftChecked])

    useEffect(() => {
        // Leaving on purpose (Back / navigation) - not a logout, which fires no
        // beforeRemove - throws the draft away.
        const unsub = navigation.addListener('beforeRemove', () => {
            draftOffRef.current = true
            void profileDraftService.clear()
        })
        return unsub
    }, [navigation])

    const savedEmail = (profile?.email ?? '').trim().toLowerCase()
    const typedEmail = form.email.trim().toLowerCase()
    const emailDirty = !!savedEmail && typedEmail !== savedEmail

    const emailChangeReady = emailDirty && EMAIL_REGEX.test(typedEmail)

    const serverPendingEmail =
        !pendingCancelled && profile?.pending_email && profile.pending_email.trim().toLowerCase() !== savedEmail
            ? profile.pending_email.trim()
            : null

    const genderDisplayValue =
        genderOptions.find(g => g.value === form.gender)?.label || ''

    const languageDisplayValue =
        LANGUAGE_OPTIONS.find(l => l.value === form.language_id)?.label || ''

    // ✅ SHOW IMAGE SOURCE PICKER
    const showImageSourcePicker = useCallback(() => {
        Alert.alert(
            t('profile:avatar.choose_source_title'),
            t('profile:avatar.choose_source_message'),
            [
                {
                    text: t('profile:avatar.take_photo'),
                    onPress: () => pickImageFromCamera(),
                },
                {
                    text: t('profile:avatar.choose_gallery'),
                    onPress: () => pickImageFromGallery(),
                },
                {
                    text: t('common:buttons.cancel'),
                    style: 'cancel',
                },
            ],
            { cancelable: true }
        )
    }, [t])

    // ✅ PICK IMAGE FROM CAMERA
    const pickImageFromCamera = useCallback(async () => {
        try {
            const permission = await ImagePicker.requestCameraPermissionsAsync()

            if (permission.status !== 'granted') {
                toastError(
                    t('profile:errors.permission_title'),
                    t('profile:errors.camera_permission')
                )
                return
            }

            const result = await ImagePicker.launchCameraAsync({
                allowsEditing: true,
                aspect: [1, 1],
                quality: 0.8,
            })

            if (!result.canceled && result.assets[0]) {
                const asset = result.assets[0]
                const ext = asset.uri.split('.').pop() ?? 'jpg'
                setPicture({
                    uri: asset.uri,
                    name: `profile_${Date.now()}.${ext}`,
                    type: `image/${ext === 'jpg' ? 'jpeg' : ext}`,
                })
                setRemovePicture(false)
            }
        } catch (error) {
            if (API_CONFIG.DEBUG) {
                console.error('❌ Camera error:', error)
            }
            toastError(
                t('profile:errors.permission_title'),
                t('profile:errors.generic_error')
            )
        }
    }, [setPicture, setRemovePicture, t])

    // ✅ PICK IMAGE FROM GALLERY
    const pickImageFromGallery = useCallback(async () => {
        try {
            const permission = await ImagePicker.requestMediaLibraryPermissionsAsync()

            if (permission.status !== 'granted') {
                toastError(
                    t('profile:errors.permission_title'),
                    t('profile:errors.permission_message')
                )
                return
            }

            const result = await ImagePicker.launchImageLibraryAsync({
                mediaTypes: 'images',
                allowsEditing: true,
                aspect: [1, 1],
                quality: 0.8,
            })

            if (!result.canceled && result.assets[0]) {
                const asset = result.assets[0]
                const ext = asset.uri.split('.').pop() ?? 'jpg'
                setPicture({
                    uri: asset.uri,
                    name: `profile_${Date.now()}.${ext}`,
                    type: `image/${ext === 'jpg' ? 'jpeg' : ext}`,
                })
                setRemovePicture(false)
            }
        } catch (error) {
            if (API_CONFIG.DEBUG) {
                console.error('❌ Gallery picker error:', error)
            }
            toastError(
                t('profile:errors.permission_title'),
                t('profile:errors.generic_error')
            )
        }
    }, [setPicture, setRemovePicture, t])

    const { changeLanguage } = useLanguageStore();

    // The actual save. `emailOverride` is used by the pending-email banner; a
    // plain Save passes nothing and the form's own email is sent.
    // ✅ Say why a save failed (audit 2026-11-26, finding 5). Offline, a 401, a
    // 5xx or a rejected photo used to stop the spinner and show nothing at all -
    // and with a rejected photo the server saves none of the other edits either.
    const reportSaveFailure = useCallback((failure?: EditProfileFailure) => {
        if (!failure) return
        if (failure === 'session_expired') {
            toastError(t('errorScreen:codes.session_expired.title'), t('errorScreen:codes.session_expired.message'))
            void handleSessionExpired()
            return
        }
        const key = failure === 'picture' ? 'save_picture_rejected'
            : failure === 'network' ? 'save_no_connection'
            : 'save_generic'
        // ✅ Alert, not a toast (layout audit 2026-11-26): the toast shows 2
        // message lines, these take 3-8 at 320-393pt (fr / nl, larger text) - the
        // "what to do now" part of the photo message was cut with "…".
        Alert.alert(t('profile:errors.save_failed_title'), t(`profile:errors.${key}`))
    }, [t, handleSessionExpired])

    const performSave = useCallback(async (emailOverride?: string) => {
        const result = await submit(emailOverride ? { email: emailOverride } : undefined)
        if (!result.ok) {
            // The inline error stands under the field, far above Save: say it here too.
            const passwordError = currentPasswordErrorCode(result.fieldErrors)
            if (passwordError) toastError(t('profile:errors.save_failed_title'), t(`profile:validation.${passwordError}`))
            reportSaveFailure(result.failure)
            return false
        }
        // Saved - nothing left to restore.
        draftOffRef.current = true
        void profileDraftService.clear()

        const langCode = getLanguageCodeFromId(form.language_id)
        if (langCode) {
            await saveLanguage(langCode)
            await changeLanguage(langCode, { screenName: ANALYTICS_SCREENS.EDIT_PROFILE, userInitiated: true })
        }

        if (result.isEmailChange && result.emailChangeToken && result.pendingEmail) {
            // ✅ The rest of the profile (name, city, DOB, language) is already
            // saved at this point. Say so before routing away, otherwise those
            // edits appear to vanish into the OTP screen with no confirmation.
            toastSuccess(
                t('profile:emailChange.code_sent_toast_title'),
                t('profile:emailChange.code_sent_toast_message', { email: result.pendingEmail }),
            )

            navigation.navigate('OTPVerificationScreen', {
                purpose: 'email_change',
                verification_token: result.emailChangeToken,
                email: result.pendingEmail,
            })
            return true
        }

        toastSuccess(t('profile:messages.success_profile_updated'))

        const customer_app_id = await tokenService.getCustomerId()
        navigation.navigate('OwnProfile', {
            customer_app_id: customer_app_id || 0,
            fromEdit: true,
        })
        return true
    }, [submit, navigation, t, form.language_id, changeLanguage, reportSaveFailure])

     const handleSave = useCallback(async () => {
        // Without the current password: performSave shows that inline, no popup first.
        if (emailChangeReady && form.currentPassword) {
            setShowEmailConfirm(true)
            return
        }
        // An obviously malformed address falls through on purpose: performSave
        // runs the real validation and surfaces the inline error, so the user
        // never gets prompted to confirm something that cannot be sent.
        await performSave()
    }, [emailChangeReady, form.currentPassword, performSave])

     const handleConfirmEmailChange = useCallback(async () => {
        // The modal stays up while the request is in flight — `loading` drives a
        // spinner on its confirm button. Close it either way afterwards: on
        // failure the inline field error needs a visible form behind it.
        await performSave()
        setShowEmailConfirm(false)
    }, [performSave])

    // ✅ Re-submitting the pending address mints a fresh OTP + token
    // (edit_profile_api.php compares against the *confirmed* email, so a still-
    // pending address reads as a new change), which is what the OTP screen needs.
    const handleVerifyPending = useCallback(async () => {
        if (!serverPendingEmail || pendingBusy) return
        setPendingBusy(true)
        try {
            // ✅ ONLY the email (second audit 2026-11-26, AUE): the whole form used
            // to go with it, so a restored draft / half-typed edit was saved by a
            // tap on "verify my email" without the user ever pressing Save.
            const result = await submit({ email: serverPendingEmail }, { onlyEmail: true })

            if (result.ok && result.emailChangeToken && result.pendingEmail) {
                navigation.navigate('OTPVerificationScreen', {
                    purpose: 'email_change',
                    verification_token: result.emailChangeToken,
                    email: result.pendingEmail,
                })
                return
            }

            // The code expired more than 24 h ago: the shop wants the password again.
            // The waiting address goes into the form, which brings up that field.
            const passwordError = currentPasswordErrorCode(result.fieldErrors)
            if (passwordError) {
                setField('email', serverPendingEmail)
                setField('currentPassword', '')
                toastError(
                    t('profile:emailChange.resend_failed_title'),
                    t(`profile:validation.${passwordError === 'too_many_attempts' ? passwordError : 'current_password_required_email'}`),
                )
                return
            }

            if (!pendingVerifyFailedOnField(result.fieldErrors)) {
                // Offline, a dead session, a server error: say THAT and leave the
                // field alone - it was being reported as "address taken".
                reportSaveFailure(result.failure ?? 'generic')
                return
            }

            // email_already_taken — another account claimed the address while it
            // sat here unconfirmed. That error arrives as an inline field error,
            // but the field is showing the *confirmed* address, so leaving it
            // there would be misleading. Clear it, say what happened, and re-read
            // the pending state.
            setField('email', form.email)
            toastError(
                t('profile:emailChange.resend_failed_title'),
                t('profile:emailChange.resend_failed_message'),
            )
            await loadProfile()
        } finally {
            setPendingBusy(false)
        }
    }, [serverPendingEmail, pendingBusy, submit, navigation, t, loadProfile, setField, form.email, reportSaveFailure])

    // ✅ Clearing the staged address needs an explicit flag — re-submitting the
    // confirmed email is a no-op server-side (and returns `no_changes` when
    // nothing else differs), because the change is only detected by comparing
    // against `email`, which never moved.
    const handleCancelPending = useCallback(async () => {
        if (!serverPendingEmail || pendingBusy) return
        setPendingBusy(true)
        try {
            const result = await submit(undefined, { cancelEmailChange: true })
            if (!result.ok) {
                reportSaveFailure(result.failure)
                return
            }
            toastSuccess(
                t('profile:emailChange.pending_cancelled_title'),
                t('profile:emailChange.pending_cancelled_message'),
            )
            setPendingCancelled(true)
        } finally {
            setPendingBusy(false)
        }
    }, [serverPendingEmail, pendingBusy, submit, t, reportSaveFailure])

    const avatarUri: string | null = picture
        ? picture.uri
        : (profile?.profile_picture && !removePicture)
            ? (profile.profile_picture)
            : null

    const avatarInitials = [form.firstname[0], form.lastname[0]]
        .filter(Boolean).join('').toUpperCase() || '?'

    if (profileLoading) {
        return (
            <SafeAreaView style={commonStyles.container} edges={safeEdges}>
                <AppHeader title={t('common:band.account')} showLogo={true} showBack />
                <View style={commonStyles.centerContainer}>
                    <ActivityIndicator size="large" color={palette.danger} />
                </View>
            </SafeAreaView>
        )
    }

    if (profileError) {
        return (
            <SafeAreaView style={commonStyles.container} edges={safeEdges}>
                <AppHeader title={t('common:band.account')} showLogo={true} showBack />
                <ErrorScreen
                    type={profileError.type}
                    title={profileError.title}
                    message={profileError.message}
                    buttonLabel={isAuthError ? t('errorScreen:codes.session_expired.button') : undefined}
                    onRetry={isAuthError ? () => { void handleSessionExpired() } : () => { setProfileLoading(true); void loadProfile().finally(() => setProfileLoading(false)) }}
                />
            </SafeAreaView>
        )
    }

    const consentLocked = Number(profile?.parent_consent) === 1

    // Asked with a new password and with a new e-mail (cyber audit item 13):
    // one field, shown under the e-mail while that is being changed.
    const currentPasswordField = (
        <FloatingLabelInput
            label={t('profile:labels.current_password')}
            value={form.currentPassword}
            onChangeText={(v) => setField('currentPassword', v)}
            iconName="key-outline"
            isPassword
            editable={!loading}
            error={!!errors.currentPassword}
            errorMessage={errors.currentPassword}
        />
    )

    return (
        <SafeAreaView style={commonStyles.container} edges={safeEdges}>
            <AppHeader title={t('common:band.account')} showLogo={true} showBack />
            <KeyboardAvoidingView
                style={[{ flex: 1 }, sidePadding]}
                behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
                keyboardVerticalOffset={10}
            >
                <ScrollView
                    contentContainerStyle={profileStyles.content}
                    keyboardShouldPersistTaps="handled"
                    showsVerticalScrollIndicator={false}
                >
                    <View style={profileStyles.profileCard}>
                        <TouchableOpacity
                            style={profileStyles.avatarWrapper}
                            onPress={showImageSourcePicker}
                            activeOpacity={0.8}
                        >
                            {avatarUri ? (
                                <Image
                                    source={{ uri: avatarUri }}
                                    cachePolicy="memory-disk"
                                    style={profileStyles.avatar}
                                    contentFit="cover"
                                />
                            ) : (
                                <View style={[profileStyles.avatar, profileStyles.avatarFallback]}>
                                    <Text style={profileStyles.initials}>{avatarInitials}</Text>
                                </View>
                            )}
                            <View style={profileStyles.cameraBtn}>
                                <Ionicons name="camera" size={16} color={palette.surface} />
                            </View>
                        </TouchableOpacity>

                        {avatarUri && (
                            <TouchableOpacity
                                style={profileStyles.removeBtn}
                                onPress={() => { setPicture(null); setRemovePicture(true) }}
                                activeOpacity={0.8}
                            >
                                <Text style={profileStyles.removeBtnText}>
                                    {t('profile:avatar.remove_photo')}
                                </Text>
                            </TouchableOpacity>
                        )}
                    </View>

                    <View style={pairRowStyle}>
                      <View style={pairHalfStyle}>
                        <FloatingLabelInput
                            label={t('profile:labels.first_name')}
                            value={form.firstname}
                            onChangeText={(v) => setField('firstname', v)}
                            iconName="person-outline"
                            required
                            editable={!loading}
                            error={!!errors.firstname}
                            errorMessage={errors.firstname}
                        />
                      </View>
                      <View style={pairHalfStyle}>
                        <FloatingLabelInput
                            label={t('profile:labels.last_name')}
                            value={form.lastname}
                            onChangeText={(v) => setField('lastname', v)}
                            iconName="people-outline"
                            required
                            editable={!loading}
                            error={!!errors.lastname}
                            errorMessage={errors.lastname}
                        />
                      </View>
                    </View>

                     <View style={profileStyles.emailFieldWrapper}>
                        <FloatingLabelInput
                            label={t('profile:labels.email')}
                            value={form.email}
                            onChangeText={(value) => setField('email', value)}
                            iconName="mail-outline"
                            editable={!loading}
                            error={!!errors.email}
                            errorMessage={errors.email}
                            autoCapitalize="none"
                            keyboardType="email-address"
                        />

                        {/* ✅ Just-in-time, not ambient: only once the typed value
                            actually differs from the saved one. */}
                        {emailChangeReady && !errors.email && (
                            <View style={profileStyles.emailChangeHintRow}>
                                <Ionicons
                                    name="information-circle-outline"
                                    size={14}
                                    color={profileStyles.emailChangeHintIcon.color}
                                    style={profileStyles.emailChangeHintIcon}
                                />
                                <Text style={profileStyles.emailChangeHintText}>
                                    {t('profile:emailChange.hint', { email: form.email.trim() })}
                                </Text>
                            </View>
                        )}
                    </View>

                    {emailDirty && currentPasswordField}

                    {/* ✅ An unconfirmed address from an earlier save. Without this
                        the pending state is invisible — the server holds it but
                        nothing in the app ever says so. Hidden mid-edit; the hint
                        above is the relevant message then. */}
                    {!!serverPendingEmail && !emailDirty && (
                        <View style={profileStyles.pendingEmailWrapper}>
                            <NoticeCard
                                icon="time-outline"
                                title={t('profile:emailChange.pending_title')}
                                message={t('profile:emailChange.pending_message', { email: serverPendingEmail })}
                            >
                                {/* ✅ wrap + rowGap: fr "Vérifier maintenant" + "Annuler le
                                    changement" need ~301pt but the notice body is
                                    214-284pt — the 2nd action ran out of the card. */}
                                <View style={[profileStyles.pendingEmailActions, { flexWrap: 'wrap', rowGap: space.sm }]}>
                                    <TouchableOpacity
                                        onPress={handleVerifyPending}
                                        disabled={pendingBusy}
                                        accessibilityRole="button"
                                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                    >
                                        <Text style={profileStyles.pendingEmailAction}>
                                            {t('profile:emailChange.pending_verify')}
                                        </Text>
                                    </TouchableOpacity>

                                    <TouchableOpacity
                                        onPress={handleCancelPending}
                                        disabled={pendingBusy}
                                        accessibilityRole="button"
                                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                    >
                                        <Text style={profileStyles.pendingEmailActionMuted}>
                                            {t('profile:emailChange.pending_cancel')}
                                        </Text>
                                    </TouchableOpacity>

                                    {pendingBusy && <ActivityIndicator size="small" color={palette.navy} />}
                                </View>
                            </NoticeCard>
                        </View>
                    )}

                    <View style={pairRowStyle}>
                      <View style={pairHalfStyle}>
                        <CountrySelector
                            label={t('profile:labels.country')}
                            value={form.countryName}
                            onSelect={handleCountrySelect}
                            isoCode={form.country_iso}
                            error={errors.countryName}
                            // ✅ Same strings RegisterScreen passes — without them the
                            // picker fell back to its English defaults in fr/nl.
                            i18n={{
                                title:             t('common:countrySelector.title'),
                                searchPlaceholder: t('common:countrySelector.searchPlaceholder'),
                                resultOne:         t('common:countrySelector.resultOne'),
                                resultMany:        t('common:countrySelector.resultMany'),
                                retry:             t('common:countrySelector.retry'),
                                errorLoad:         t('common:countrySelector.errorLoad'),
                                errorNetwork:      t('common:countrySelector.errorNetwork'),
                                emptyResult:       t('common:countrySelector.emptyResult'),
                            }}
                        />
                      </View>
                      <View style={pairHalfStyle}>
                        <FloatingLabelInput
                            label={t('profile:labels.city')}
                            value={form.city}
                            onChangeText={(v) => setField('city', v)}
                            iconName="location-outline"
                            editable={!loading}
                            error={!!errors.city}
                            errorMessage={errors.city}
                        />
                      </View>
                    </View>

                    <FloatingLabelInput
                        label={t('profile:labels.dob')}
                        value={form.dob}
                        onChangeText={(v) => setField('dob', v)}
                        iconName="calendar-outline"
                        isDatePicker
                        // ✅ A date of birth cannot be in the future. This is the
                        // prop the dangling comment here was waiting for - without
                        // it the picker allowed one, and the old age calculation
                        // turned it into a NEGATIVE age that tripped the under-13
                        // branch and told them they were too young.
                        maximumDate={new Date()}
                        pickerDoneLabel={t('common:buttons.done')}
                        pickerCancelLabel={t('common:buttons.cancel')}
                        editable={!loading}
                        error={!!errors.dob}
                        errorMessage={errors.dob}
                    />

                    {/* ✅ Parent / guardian consent — only when the date of birth
                        now in the form puts the person at 13 to 17. Hidden for an
                        adult and for a blank date, which is allowed: Apple does
                        not require one and the API applies no age rule without
                        one. The hook only REQUIRES the tick when the date is
                        actually being changed into that band, so a member already
                        on one is not locked out of editing anything else.

                        Once consent IS on file the box is read-only. Unticking it
                        used to be possible and did nothing: the hook only ever
                        sends parent_consent='1', and edit_profile_api has no
                        branch that writes a 13-to-17 account back to 0 - it only
                        clears consent when the date becomes adult. So the save
                        succeeded, the box came back ticked, and it looked broken.
                        consentLocked was added for this but was wired to the
                        label only, leaving the box itself tappable. */}
                    {needsParentConsent(form.dob) && (
                        <>
                            <View style={profileStyles.consentContainer}>
                                <TouchableOpacity
                                    style={[
                                        profileStyles.consentCheckbox,
                                        form.parentConsent && profileStyles.consentCheckboxActive,
                                        consentLocked && profileStyles.consentCheckboxLocked,
                                    ]}
                                    onPress={() => setField('parentConsent', !form.parentConsent)}
                                    activeOpacity={0.8}
                                    disabled={loading || consentLocked}
                                >
                                    {form.parentConsent && (
                                        <Ionicons name="checkmark" size={16} color={palette.surface} />
                                    )}
                                </TouchableOpacity>

                                <TouchableOpacity
                                    onPress={() => setField('parentConsent', !form.parentConsent)}
                                    activeOpacity={0.8}
                                    disabled={loading || consentLocked}
                                    style={{ flex: 1 }}
                                >
                                    <Text
                                        style={[
                                            profileStyles.consentText,
                                            consentLocked && profileStyles.consentCheckboxLocked,
                                        ]}
                                    >
                                        {t('profile:labels.parent_consent')}
                                    </Text>
                                </TouchableOpacity>
                            </View>
                            {errors.parentConsent && (
                                <Text style={profileStyles.consentError}>
                                    {errors.parentConsent}
                                </Text>
                            )}
                        </>
                    )}

                    <FloatingLabelInput
                        label={t('profile:labels.gender')}
                        value={genderDisplayValue}
                        onChangeText={(label) => {
                            const selected = genderOptions.find(g => g.label === label)
                            if (selected) setField('gender', selected.value)
                        }}
                        iconName="people-outline"
                        isDropdown
                        options={genderOptions.map(g => g.label)}
                        editable={!loading}
                        error={!!errors.gender}
                        errorMessage={errors.gender}
                    />

                    {/* ✅ Language Selector */}
                    <FloatingLabelInput
                        label={t('profile:labels.language')}
                        value={languageDisplayValue}
                        onChangeText={(label) => {
                            const selected = LANGUAGE_OPTIONS.find(l => l.label === label)
                            if (selected) setField('language_id', selected.value)
                        }}
                        iconName="language-outline"
                        isDropdown
                        options={LANGUAGE_OPTIONS.map(l => l.label)}
                        editable={!loading}
                        error={false}
                    />

                    <SectionHeader
                        title={t('profile:sections.change_password')}
                        subtitle={t('profile:sections.password_hint')}
                    />

                    {!emailDirty && currentPasswordField}

                    <FloatingLabelInput
                        label={t('profile:labels.new_password')}
                        value={form.password}
                        onChangeText={(v) => setField('password', v)}
                        iconName="lock-closed-outline"
                        isPassword
                        editable={!loading}
                        error={!!errors.password}
                        errorMessage={errors.password}
                    />

                    <FloatingLabelInput
                        label={t('profile:labels.confirm_password')}
                        value={form.confirmPassword}
                        onChangeText={(v) => setField('confirmPassword', v)}
                        iconName="lock-open-outline"
                        isPassword
                        editable={!loading}
                        error={!!errors.confirmPassword}
                        errorMessage={errors.confirmPassword}
                    />

                    <TouchableOpacity
                        style={[
                            commonStyles.primaryButton,
                            profileStyles.saveButton,
                            loading && profileStyles.saveBtnDisabled
                        ]}
                        onPress={handleSave}
                        disabled={loading}
                        activeOpacity={0.85}
                    >
                        {loading ? (
                            <ActivityIndicator color={palette.surface} size="small" />
                        ) : (
                            <Text style={commonStyles.primaryButtonText}>
                                {t('profile:buttons.save_changes')}
                            </Text>
                        )}
                    </TouchableOpacity>

                    {success && !emailChanged && (
                        <View style={profileStyles.successBanner}>
                            <Ionicons name="checkmark-circle" size={18} color={palette.lime} />
                            <Text style={profileStyles.successText}>
                                {t('profile:messages.success_profile_updated')}
                            </Text>
                        </View>
                    )}
                </ScrollView>
            </KeyboardAvoidingView>
            <EmailChangeConfirmModal
                visible={showEmailConfirm}
                newEmail={form.email.trim()}
                loading={loading}
                onConfirm={handleConfirmEmailChange}
                onClose={() => setShowEmailConfirm(false)}
            />
        </SafeAreaView>
    )
}

const SectionHeader = ({ title, subtitle }: { title: string; subtitle?: string }) => (
    <View style={profileStyles.sectionHeader}>
        <Text style={profileStyles.sectionTitle}>{title}</Text>
        {subtitle && <Text style={profileStyles.sectionSubtitle}>{subtitle}</Text>}
        <View style={profileStyles.sectionLine} />
    </View>
)

export default EditProfileScreen