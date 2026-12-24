import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { persistDraftFile, clearDraftFiles } from './draftFile';
import {
  KeyboardAvoidingView,
  ScrollView,
  Platform,
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets  } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { AppHeader } from '../../components/common/AppHeader';
import { commonStyles, spacing, palette } from '../../styles/common.styles';
import { PersonalEventProps } from '../../types/navigation';
import FloatingLabelInput from '../../components/FloatingLabelInput';
import { personalStyles } from '../../styles/personalEvent.styles';
import { toastError, toastSuccess } from '../../../utils/toast';
import RegistrationModal from '../../components/RegistrationModal';
import ErrorModal from '../../components/ErrorModal';
import {
  createPersonalEvent,
  formatFileSize,
  getDeviceTimezone,
  isValidGPXFile,
} from '../../services/personalEventService';
import { API_CONFIG } from '../../constants/config';
import { usePersonalEventForm } from '../../hooks/usePersonalEventForm';
import { startOfToday } from '../../utils/dateValidation';
import { useFileUpload } from '../../hooks/useFileUpload';
import { useDimensions } from '../../hooks/useDimensions';
import { useLandscapeSidePadding } from '../../hooks/useLandscapeSidePadding';
import { tokenService } from '../../services/tokenService';
import { analyticsService } from '../../services/analyticsService';
import { raceReadyService } from '../../services/raceReadyService';
import {
  tryBeginSubmit,
  endSubmit,
  hasNoMappedField,
  PERSONAL_EVENT_DRAFT_KEY,
  isGpxErrorCode,
  serializeDraft,
  parseDraft,
  isDraftOfLoggedOutOwner,
} from './personalEventGuards';

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

type RegistrationStatus = 'membership_required' | 'limit_reached' | 'membership_upcoming' | null;

const CreatePersonalEvent: React.FC<PersonalEventProps> = ({ navigation, route }) => {
  const { t } = useTranslation(['personal', 'common']);
  const { width, height } = useDimensions();
    const insets = useSafeAreaInsets(); 
    const isGestureNav = insets.bottom > 0;
    // ✅ A real boolean — `width` alone was always truthy. Edges are unchanged
    // in effect (portrait has no side/bottom inset where the branches differ).
    const isLandscape = width > height;
    // ✅ Notch clearance in landscape, where edges fall back to ['bottom'].
    const sidePadding = useLandscapeSidePadding();

  // ✅ GPX file URI and filename passed from share intent (may be undefined)
  const sharedFileUri = route?.params?.sharedFileUri;
  const sharedFileName = route?.params?.sharedFileName;

  const EVENT_TYPE_OPTIONS = useMemo(
    () => [
      { label: t('personal:eventTypes.organizedWithResults'), value: 1 },
      { label: t('personal:eventTypes.organizedWithoutResults'), value: 2 },
      { label: t('personal:eventTypes.training'), value: 3 },
    ],
    [t]
  );

  const CATEGORY_OPTIONS = useMemo(
    () => [
      { label: t('personal:categoryTypes.walking'), value: 64 },
      { label: t('personal:categoryTypes.running'), value: 59 },
      { label: t('personal:categoryTypes.cycling'), value: 60 },
    ],
    [t]
  );

  const {
    formData,
    errors,
    handlers,
    setFieldError,
    clearAllErrors,
    validateForm,
    resetForm,
  } = usePersonalEventForm();

  // ✅ A brand-new event can never be back-dated, so the picker floor is today.
  const minDate = useMemo(() => startOfToday(), []);

  const { selectedFile, setSelectedFile, pickFile, viewFile, removeFile, clearFile } = useFileUpload(
    MAX_FILE_SIZE,
    (message) => setFieldError('file', message)
  );

  const [isSubmitting, setIsSubmitting] = useState(false);
  // ✅ Synchronous submit gate (audit 2026-11-26): isSubmitting is state, seen
  // only after a re-render, so two taps in one frame both created an event.
  const submitGateRef = useRef(false);
  // Read on open: a 401 logout wipes the stored id before Save returns.
  const customerIdRef = useRef<number | null>(null);
  const [registrationModalVisible, setRegistrationModalVisible] = useState(false);
  const [registrationStatus, setRegistrationStatus] = useState<RegistrationStatus>(null);
  const [membershipLimit, setMembershipLimit] = useState<number | undefined>(undefined);
  const [membershipStartDate, setMembershipStartDate] = useState<string | undefined>(undefined);
  const [errorModalVisible, setErrorModalVisible] = useState(false);
  const [errorTitleKey, setErrorTitleKey] = useState('');
  const [errorMessageKey, setErrorMessageKey] = useState('');

  // ✅ Pre-select GPX file when opened via share intent
  // fileName resolved by MainActivity at intent time so it's always correct
  useEffect(() => {
    if (!sharedFileUri) return;

    const name = sharedFileName
      ?? sharedFileUri.split('/').pop()?.split('?')[0]
      ?? 'shared.gpx';

    setSelectedFile({
      uri: sharedFileUri,
      name: name.toLowerCase().endsWith('.gpx') ? name : 'shared.gpx',
      mimeType: 'application/gpx+xml',
      size: undefined,
    });
  }, [sharedFileUri, sharedFileName]);

  // ✅ Put back a form kept across a login (audit 2026-11-26, finding 17).
  // A logged-out Save got 401 → Login, and the login flow ends on Profile /
  // Home, so the details and the shared GPX were lost. One-shot: read, apply,
  // remove. A file shared into THIS opening wins over the stored one.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        customerIdRef.current = await tokenService.getCustomerId();
        if (isDraftOfLoggedOutOwner(await AsyncStorage.getItem(PERSONAL_EVENT_DRAFT_KEY), customerIdRef.current)) return;
        const draft = parseDraft(await AsyncStorage.getItem(PERSONAL_EVENT_DRAFT_KEY), Date.now(), customerIdRef.current);
        await AsyncStorage.removeItem(PERSONAL_EVENT_DRAFT_KEY);
        // ✅ No draft, or its file is not used (a new share wins): drop the
        // kept copy now (re-audit 2026-11-26, N5). A used copy is dropped once
        // the event is created.
        if (!draft || !draft.file || sharedFileUri) void clearDraftFiles(FileSystem);
        if (!draft || cancelled) return;
        if (draft.name) handlers.handleNameChange(draft.name);
        const type = EVENT_TYPE_OPTIONS.find((o) => o.value === draft.eventTypeId);
        if (type) handlers.handleEventTypeChange(type);
        const category = CATEGORY_OPTIONS.find((o) => o.value === draft.categoryId);
        if (category) handlers.handleCategoryChange(category);
        if (draft.date) handlers.handleDateChange(draft.date);   // a past date is refused there
        if (draft.startTime) handlers.handleStartTimeChange(draft.startTime);
        if (draft.file && !sharedFileUri) {
          setSelectedFile({ uri: draft.file.uri, name: draft.file.name, mimeType: draft.file.mimeType, size: draft.file.size });
        }
      } catch { /* no draft — an empty form, as before */ }
    })();
    return () => { cancelled = true; };
    // Mount only: a later language change must not re-apply anything.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const showErrorModal = useCallback((titleKey: string, messageKey: string) => {
    setErrorTitleKey(titleKey);
    setErrorMessageKey(messageKey);
    setErrorModalVisible(true);
  }, []);

  const closeRegistrationModal = useCallback(() => {
    setRegistrationModalVisible(false);
    setRegistrationStatus(null);
    setMembershipLimit(undefined);
    setMembershipStartDate(undefined);
  }, []);

  const applyApiFieldErrors = useCallback((fields: string[]) => {
    fields.forEach((code) => {
      switch (code) {
        case 'name_required':
          setFieldError('name', t('personal:errors.nameRequired'));
          break;
        case 'event_type_required':
          setFieldError('eventType', t('personal:errors.eventTypeRequired'));
          break;
        case 'category_id_required':
          setFieldError('category', t('personal:errors.categoryRequired'));
          break;
        case 'category_id_invalid':                                           
          setFieldError('category', t('personal:errors.categoryInvalid'));    
          break;
        case 'race_date_required':
          setFieldError('date', t('personal:errors.dateRequired'));
          break;
        case 'race_date_invalid':
          setFieldError('date', t('personal:errors.invalidDate'));
          break;
        case 'start_hour_invalid':
          setFieldError('startTime', t('personal:errors.invalidStartTime'));
          break;
        // ✅ The phone's zone was refused (audit 2026-11-26). Unmapped, it was
        // a debug log and the user saw nothing at all.
        case 'timezone_required':
        case 'timezone_invalid':
          setFieldError('startTime', t('personal:errors.timezoneInvalid'));
          break;
        case 'gpx_too_large':
          setFieldError('file', t('personal:errors.fileTooLarge', { size: MAX_FILE_SIZE / (1024 * 1024) }));
          break;
        case 'gpx_invalid_type':
        case 'gpx_invalid_content':
          setFieldError('file', t('personal:errors.invalidFileType'));
          break;
        case 'gpx_upload_failed':
        case 'gpx_save_failed':
        case 'gpx_read_failed':
          setFieldError('file', t('personal:errors.filePickFailed'));
          break;
        default:
          if (API_CONFIG.DEBUG) console.log('⚠️ Unhandled API field error:', code);
          break;
      }
    });
  }, [setFieldError, t]);

  const handleSubmit = useCallback(async () => {
    // ✅ Gate first, before any await or state read (audit 2026-11-26): the
    // second tap of a double tap is refused here, in the same frame.
    if (submitGateRef.current) return;
    clearAllErrors();

    if (!validateForm()) return;
    if (isSubmitting) return;
    if (!tryBeginSubmit(submitGateRef)) return;

    // After validation passes, so this counts real submit attempts rather
    // than every tap on a half-filled form.
    void analyticsService.logCreateEventStep('started');

    try {
      setIsSubmitting(true);

      const deviceTimezone = getDeviceTimezone();

      const response = await createPersonalEvent({
        name: formData.name.trim(),
        eventTypeId: formData.selectedEventType?.value ?? null,
        categoryId: formData.selectedCategory?.value ?? null,
        date: formData.date,
        startTime: formData.startTime,
        timezone: deviceTimezone,
        selectedFile: selectedFile || undefined,
      });

      const action = response.action || 'unknown_error';

      if (action !== 'registered' && action !== 'success') {
        // membership_required and limit_reached are commercial signals, not
        // errors — the action code says which.
        void analyticsService.logCreateEventStep('blocked', action);
        switch (action) {
          case 'membership_required':
            setRegistrationStatus('membership_required');
            setRegistrationModalVisible(true);
            break;
          case 'limit_reached':
            setRegistrationStatus('limit_reached');
            setMembershipLimit(response.membership_limit);
            setRegistrationModalVisible(true);
            break;
          case 'membership_upcoming':
            setRegistrationStatus('membership_upcoming');
            setMembershipStartDate(response.membership_start_date);
            setRegistrationModalVisible(true);
            break;
          case 'customer_invalid':
            showErrorModal('personal:errors.customerInvalidTitle', 'personal:errors.customerInvalidMessage');
            break;
          case 'participant_insert_failed':
            showErrorModal('personal:errors.createFailedTitle', 'personal:errors.participantInsertFailed');
            break;
          case 'validation_failed':
            // ✅ Only codes the form can show count (audit 2026-11-26): with
            // none of them the form stayed silent, so say it generically.
            if (response.fields && response.fields.length > 0 && !hasNoMappedField(response.fields)) {
              applyApiFieldErrors(response.fields);
            } else {
              showErrorModal('personal:errors.validationErrorTitle', 'personal:errors.validationErrorMessage');
            }
            break;
          case 'validation_error':
          case 'missing_parameters':
            showErrorModal('personal:errors.validationErrorTitle', 'personal:errors.validationErrorMessage');
            break;
          case 'unauthorized':
          case 'token_invalid':
          case 'token_expired':
            // ✅ Keep the form for after the login (finding 17) — see the
            // draft effect above. Best-effort: Login opens either way.
            try {
              // ✅ Keep a COPY of the GPX (re-audit 2026-11-26, N5): an Android
              // content:// grant dies with the process, so after the login the
              // restored file failed at Save. See draftFile.ts.
              const keptUri = selectedFile
                ? await persistDraftFile(FileSystem, selectedFile.uri, selectedFile.name, Date.now())
                : null;
              await AsyncStorage.setItem(PERSONAL_EVENT_DRAFT_KEY, serializeDraft({
                customerId: customerIdRef.current,
                name: formData.name,
                eventTypeId: formData.selectedEventType?.value ?? null,
                categoryId: formData.selectedCategory?.value ?? null,
                date: formData.date,
                startTime: formData.startTime,
                file: selectedFile && keptUri
                  ? { uri: keptUri, name: selectedFile.name, mimeType: selectedFile.mimeType, size: selectedFile.size }
                  : null,
              }, Date.now()));
            } catch { /* silent */ }
            navigation.navigate('LoginScreen');
            break;
          default:
            // ✅ A file error as a top-level code (second audit 2026-11-26):
            // shown on the file, not "try again later" for a file that can
            // never be accepted. Newer servers send it as validation_failed.
            if (isGpxErrorCode(action)) {
              applyApiFieldErrors([action]);
              break;
            }
            showErrorModal('personal:errors.createFailedTitle', 'personal:errors.createFailedMessage');
            break;
        }
        return;
      }
      if (response.success) {
        toastSuccess(t('personal:success.title'), response.message || t('personal:success.message'));
        // Captured before resetForm() clears it — used by Get race-ready below.
        const createdName = formData.name.trim();
        // Same key Home uses for this race: custom_<product_custom_app_id>
        // (create_custom_event_api returns it as event.product_custom_app_id).
        const createdId = Number(response.event?.product_custom_app_id) || 0;
        const createdKey = createdId > 0 ? `custom_${createdId}` : null;
        resetForm();
        clearFile();
        void clearDraftFiles(FileSystem);   // ✅ a kept draft copy is no longer needed (N5)
        await analyticsService.markAsParticipant('create_event'); 
        void analyticsService.logCreateEventStep('completed');
        const customerId = await tokenService.getCustomerId();   // same method used in athleteProfileService.ts
        navigation.navigate('OwnProfile', {
            customer_app_id: customerId,
            fromEdit: true,
        } as never);
        // A custom event is a "just connected" moment too — open Get
        // race-ready on top of the profile if anything is missing.
        setTimeout(() => {
          void raceReadyService.maybeOpen({ raceKey: createdKey, raceName: createdName, source: 'custom_event', onlyFromRoute: 'OwnProfile' });
        }, 600);
      } else {
        throw new Error(response.message || 'API_ERROR');
      }
    } catch (error: any) {
      const message = error.message === 'API_ERROR'
        ? t('personal:errors.createFailed')
        : error.message;
      // 'failed' was declared in the union but unreachable — the catch logged
      // nothing, so a thrown/network failure looked identical to the user
      // simply never finishing. Only the error CODE is sent, never the
      // message: error.message can contain server text or user input.
      void analyticsService.logCreateEventStep(
        'failed',
        error?.message === 'API_ERROR' ? 'api_error' : 'exception',
      );
      toastError(t('common:errors.generic'), message);
    } finally {
      setIsSubmitting(false);
      endSubmit(submitGateRef);
    }
  }, [
    clearAllErrors, validateForm, isSubmitting, formData,
    selectedFile, resetForm, clearFile, navigation,
    showErrorModal, applyApiFieldErrors, t,
  ]);

  return (
    <SafeAreaView style={commonStyles.container} edges={isLandscape && !isGestureNav ? ['left','right'] : ['bottom']}>
      <AppHeader title={t('common:band.newPersonalEvent')} showLogo={true} showBack />

      <KeyboardAvoidingView
        style={[{ flex: 1 }, sidePadding]}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        // ✅ 0, not 80: RN's KAV uses its onLayout frame, relative to a
        // SafeAreaView that starts at the screen top (headerShown false), so
        // AppHeader is already counted. 80 lifted the form 80pt clear of the
        // keyboard — in landscape that left ~0-20pt of form while typing.
        keyboardVerticalOffset={0}
      >
        <ScrollView
          style={{ flex: 1 }}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ flexGrow: 1, paddingBottom:spacing.xxxxl }}
          keyboardShouldPersistTaps="handled"
        >
          <View style={personalStyles.formContainer}>
            {/* Event Name */}
            <View style={personalStyles.fieldWrapper}>
              <FloatingLabelInput
                label={t('personal:name')}
                value={formData.name}
                onChangeText={handlers.handleNameChange}
                iconName="person-circle-outline"
                required
                editable={!isSubmitting}
                error={!!errors.name}
              />
              {errors.name && <Text style={personalStyles.errorText}>{errors.name}</Text>}
            </View>

            <View style={personalStyles.fieldWrapper}>
              <FloatingLabelInput
                label={t('personal:category')}
                value={formData.selectedCategory?.label ?? ''}
                onChangeText={() => { }}
                isDropdown
                options={CATEGORY_OPTIONS}
                onSelect={handlers.handleCategoryChange}
                required
                editable={!isSubmitting}
                error={!!errors.category}
              />
              {errors.category && (
                <Text style={personalStyles.errorText}>{errors.category}</Text>
              )}
            </View>

            {/* Event Type */}
            <View style={personalStyles.fieldWrapper}>
              <FloatingLabelInput
                label={t('personal:type')}
                value={formData.selectedEventType?.label ?? ''}
                onChangeText={() => { }}
                isDropdown
                options={EVENT_TYPE_OPTIONS}
                onSelect={handlers.handleEventTypeChange}
                required
                editable={!isSubmitting}
                error={!!errors.eventType}
              />
              {errors.eventType && <Text style={personalStyles.errorText}>{errors.eventType}</Text>}
            </View>

            {/* Date */}
            <View style={personalStyles.fieldWrapper}>
              <FloatingLabelInput
                label={t('personal:date')}
                value={formData.date}
                onChangeText={handlers.handleDateChange}
                iconName="calendar-outline"
                isDatePicker
                // ✅ Past dates greyed out in the picker; handleDateChange still
                // guards, since some Android OEM pickers ignore minimumDate.
                minimumDate={minDate}
                required
                editable={!isSubmitting}
                error={!!errors.date}
              />
              {errors.date && <Text style={personalStyles.errorText}>{errors.date}</Text>}
            </View>

            {/* Start Time — optional */}
            <View style={personalStyles.fieldWrapper}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <View style={{ flex: 1 }}>
                  <FloatingLabelInput
                    label={t('personal:startTime')}
                    value={formData.startTime}
                    onChangeText={handlers.handleStartTimeChange}
                    iconName="time-outline"
                    isTimePicker
                    editable={!isSubmitting}
                    error={!!errors.startTime}
                  />
                </View>
                {formData.startTime ? (
                  <TouchableOpacity
                    onPress={handlers.handleClearStartTime}
                    disabled={isSubmitting}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    style={{ marginLeft: 8, marginBottom: 8 }}
                  >
                    <Ionicons name="close-circle" size={22} color={palette.textMuted} />
                  </TouchableOpacity>
                ) : null}
              </View>
              {errors.startTime && <Text style={personalStyles.errorText}>{errors.startTime}</Text>}
            </View>

            {/* GPX File Upload */}
            <View style={{ marginTop: spacing.md }}>
              {!selectedFile ? (
                <TouchableOpacity
                  style={[personalStyles.uploadBox, errors.file && personalStyles.uploadBoxError]}
                  onPress={pickFile}
                  activeOpacity={0.8}
                  disabled={isSubmitting}
                >
                  <Ionicons name="cloud-upload-outline" size={40} color={palette.navy} />
                  <Text style={personalStyles.uploadTitle}>{t('personal:file.uploadTitle')}</Text>
                  <Text style={personalStyles.uploadSubtitle}>
                    {t('personal:file.uploadSubtitle', { size: MAX_FILE_SIZE / (1024 * 1024) })}
                  </Text>
                </TouchableOpacity>
              ) : (
                <View style={personalStyles.fileCard}>
                  <View style={personalStyles.fileLeft}>
                    <View style={personalStyles.fileIconContainer}>
                      <Ionicons name="document-outline" size={28} color={palette.navy} />
                    </View>
                    <View style={personalStyles.fileDetails}>
                      <Text numberOfLines={1} ellipsizeMode="middle" style={personalStyles.fileName}>{selectedFile.name}</Text>
                      <Text style={personalStyles.fileSize}>{formatFileSize(selectedFile.size)}</Text>
                    </View>
                  </View>
                  <View style={personalStyles.actions}>
                    <TouchableOpacity
                      style={personalStyles.actionButton}
                      onPress={viewFile}
                      disabled={isSubmitting}
                      activeOpacity={0.7}
                    >
                      <Ionicons name="eye-outline" size={20} color={palette.textBody} />
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={personalStyles.actionButton}
                      onPress={removeFile}
                      disabled={isSubmitting}
                      activeOpacity={0.7}
                    >
                      <Ionicons name="close-circle" size={20} color={palette.danger} />
                    </TouchableOpacity>
                  </View>
                </View>
              )}
              {errors.file && <Text style={personalStyles.errorText}>{errors.file}</Text>}
            </View>

            <Text style={personalStyles.subtitle}>{t('personal:fileInfo')}</Text>

            {/* Submit Button */}
            <TouchableOpacity
              style={[
                commonStyles.primaryButton,
                { marginTop: spacing.xxxl, marginBottom: spacing.xl },
                isSubmitting && { opacity: 0.6 },
              ]}
              onPress={handleSubmit}
              disabled={isSubmitting}
              activeOpacity={0.8}
            >
              {isSubmitting ? (
                <ActivityIndicator size="small" color={palette.surface} />
              ) : (
                <Text style={commonStyles.primaryButtonText}>{t('personal:button.save')}</Text>
              )}
            </TouchableOpacity>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <RegistrationModal
        visible={registrationModalVisible}
        status={registrationStatus}
        distanceName={formData.name || t('personal:title')}
        membershipLimit={membershipLimit}
        membershipStartDate={membershipStartDate}
        onClose={closeRegistrationModal}
      />

      <ErrorModal
        visible={errorModalVisible}
        titleKey={errorTitleKey}
        messageKey={errorMessageKey}
        onClose={() => setErrorModalVisible(false)}
      />
    </SafeAreaView>
  );
};

export default CreatePersonalEvent;