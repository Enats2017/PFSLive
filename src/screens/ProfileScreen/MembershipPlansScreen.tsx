import React, { useState, useEffect, useRef } from 'react';
import {
    View,
    Text,
    TouchableOpacity,
    ScrollView,
    ActivityIndicator,
    Linking,
    Alert,
    useWindowDimensions,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { useNavigation } from '@react-navigation/native';
import { commonStyles, palette, space } from '../../styles/common.styles';
import { AppHeader } from '../../components/common/AppHeader';
import { useLandscapeSidePadding, useSafeAreaEdges } from '../../hooks/useLandscapeSidePadding';
import { Button } from '../../components/ui';
import { membershipPlansStyle as styles, COLORS } from '../../styles/membershipPlans.styles';
import { useMembershipPlans, PlanId, PLAN_IDS, PURCHASE_UNCONFIRMED, PURCHASE_OTHER_ACCOUNT, PURCHASE_CREDITED_OTHER, PURCHASE_SANDBOX_REFUSED } from '../../hooks/useMembershipplans';
import { activationBuyBlock } from '../../hooks/iapPurchaseFlow';
import MembershipPlanModel, { ModalActionType } from '../../components/MembershipPlanModel';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { MembershipPlansScreenpops, RootStackParamList } from '../../types/navigation';
import { tokenService } from '../../services/tokenService';
import PurchaseStatusModal from '../../components/PurchaseStatusModal';
import { analyticsService } from '../../services/analyticsService';

interface PlanData {
    name: string;
    badge: string;
    // No `price`. A hardcoded figure here was shown whenever StoreKit had not
    // answered, and it had drifted: the app quoted EUR 59,99 for a plan selling
    // at EUR 39. StoreKit is the only source of a price now - if it has not
    // answered, the card shows a spinner rather than a number that may be wrong.
    period: string;
    features: string[];
    popularLabel?: string;
}

type MembershipPlansNavigationProp =
    NativeStackNavigationProp<
        RootStackParamList,
        'MembershipPlansScreen'
    >;

const MembershipPlansScreen: React.FC<{ onBack?: () => void }> = ({ onBack }) => {
    const { t, i18n } = useTranslation(['membership']);
    const navigation = useNavigation<MembershipPlansNavigationProp>();
    const [selected, setSelected] = useState<PlanId>('basic');
    const [modalAction, setModalAction] = useState<ModalActionType | null>(null);
    const [modalPlanId, setModalPlanId] = useState<PlanId | null>(null);
    const customerAppIdRef = useRef<number | null>(null);
    // Carries the product_id from the purchase REQUEST to the confirmed
    // RESULT effect below, which doesn't otherwise receive it.
    const pendingProductIdRef = useRef<string | null>(null);
    const insets = useSafeAreaInsets();
    const sidePadding = useLandscapeSidePadding();   // landscape: body clear of the notch (audit 2026-10-22)
    const safeEdges = useSafeAreaEdges();
    // ✅ Below 400pt or with larger text the sessions badge gets its own line
    // under the name (layout audit 2026-10-22): name, badge, price and period
    // on one row left the badge empty / "5 sess…" at 320-360pt, and at ×1.35
    // the row ran ~50pt past the card. Wider phones keep the one-row layout
    // (see the layout note in membershipPlans.styles.ts).
    const { width: windowWidth, fontScale } = useWindowDimensions();
    const badgeOwnLine = windowWidth < 400 || fontScale > 1;


    const {
        plansData,
        loadingPlans,
        plansError,
        planByTier,
        singlePlan,
        visibleTiers,
        storeProducts,
        loadingPrices,
        defaultSelectedTier,
        refetchPlans,
        requestPurchase,
        purchaseLoading,
        purchaseResult,
        purchaseError,
        resetPurchase,
        restorePurchases,
        restoreLoading,
        restoreResult,
        restoreError,
        resetRestore,
        purchaseButtonLoading,
        unconfirmedPayment,
        retryUnconfirmed,
        retryingUnconfirmed,
        checkingStore,
        storeUnavailable,
        paymentPending,
        purchasePendingApproval,
        resetPendingApproval,
    } = useMembershipPlans();

    // ✅ Apple's own "manage subscriptions" page (audit #17): buying the plan
    // you already hold only re-ran the purchase flow, logged a fake conversion
    // and "succeeded" with nothing bought.
    const MANAGE_SUBSCRIPTIONS_URL = 'https://apps.apple.com/account/subscriptions';

    useEffect(() => {
        if (!purchasePendingApproval) return;
        Alert.alert(
            t('membership:pendingApproval.title'),
            t('membership:pendingApproval.message')
        );
        resetPendingApproval();
    }, [purchasePendingApproval]);

    useEffect(() => {
        if (restoreResult === "success") {
            Alert.alert(
                t('membership:restoreSuccess.title'),
                t('membership:restoreSuccess.message')
            );
            resetRestore();
            // Optionally navigate back / refresh profile
        } else if (restoreResult === "none") {
            Alert.alert(
                t('membership:restoreNone.title'),
                t('membership:restoreNone.message')
            );
            resetRestore();
        } else if (restoreResult === "pending") {
            // ✅ Credited, activated by the server shortly (audit #3) - it
            // used to say "nothing to restore" here.
            Alert.alert(
                t('membership:restorePending.title'),
                t('membership:restorePending.message')
            );
            resetRestore();
        } else if (restoreResult === "other_account") {
            // ✅ The subscription belongs to another Livio account (audit #11).
            Alert.alert(
                t('membership:restoreOtherAccount.title'),
                t('membership:restoreOtherAccount.message')
            );
            resetRestore();
        } else if (restoreResult === "credited_other_account") {
            // ✅ Bought from another Livio account, and credited to it (re-audit PN7).
            Alert.alert(
                t('membership:restoreCreditedOther.title'),
                t('membership:restoreCreditedOther.message')
            );
            resetRestore();
        } else if (restoreResult === "error") {
            // ✅ A verify failed: not "nothing found" (audit #3).
            Alert.alert(
                t('membership:restoreError.title'),
                t('membership:restoreError.message')
            );
            resetRestore();
        }
    }, [restoreResult]);

    useEffect(() => {
        if (restoreError) {
            Alert.alert(
                t('membership:restoreError.title'),
                t('membership:restoreError.message')
            );
            resetRestore();
        }
    }, [restoreError]);

    useEffect(() => {
        if (defaultSelectedTier) setSelected(defaultSelectedTier);
    }, [defaultSelectedTier]);

    // `selected` is seeded with 'basic' and defaultSelectedTier only fires for
    // an active member, so without this a tier the backend no longer returns
    // could stay selected - the card would be gone from the list while the
    // bottom CTA still said "Continue with" it and tried to buy it.
    useEffect(() => {
        if (visibleTiers.length > 0 && !visibleTiers.includes(selected)) {
            setSelected(visibleTiers[visibleTiers.length - 1]);
        }
    }, [visibleTiers, selected]);

    useEffect(() => {
        const loadCustomerId = async () => {
            const id = await tokenService.getCustomerId();
            customerAppIdRef.current = id;
        };
        loadCustomerId();
    }, []);

    // ✅ Build language-aware legal URLs (en/nl/fr)
    const getLegalUrls = () => {
        const lang = i18n.language?.split('-')[0]; // 'fr-FR' → 'fr'
        const code = (lang === 'nl' || lang === 'fr') ? lang : 'en'; // fallback to en

        return {
            privacy: `https://my.liviolive.com/${code}-privacy-livio`,
            terms: `https://www.apple.com/legal/internet-services/itunes/dev/stdeula/`,
        };
    };

    const getPlan = (id: PlanId): PlanData =>
        t(`membership:plans.${id}`, { returnObjects: true }) as PlanData;

    const getSessionsLabel = (id: PlanId): string => {
        const apiPlan = planByTier[id];
        if (!apiPlan) return getPlan(id).badge;
        if (apiPlan.unlimited) return t('membership:sessions.unlimited');
        return t('membership:sessions.count', { count: apiPlan.sessions });
    };

    const formatPriceSymbolFirst = (price: string): string => {
        const match = price.match(/^([\d.,]+)\s*([^\d\s]+)$/);
        if (match) {
            const [, amount, symbol] = match;
            return `${symbol} ${amount}`;
        }
        return price;
    };

    // null = we do not have a price from StoreKit. The caller shows a spinner.
    const getPriceLabel = (id: PlanId): string | null => {
        const apiPlan = planByTier[id];
        if (!apiPlan) return null;
        const storePrice = storeProducts[apiPlan.product_id];
        if (!storePrice) return null;

        const currentLang = i18n.language?.split('-')[0]; // handles 'fr-FR' -> 'fr'
        if (currentLang === 'fr') {
            return storePrice; // raw API format, no reformatting
        }

        return formatPriceSymbolFirst(storePrice);
    };

    const handlePlanPress = (id: PlanId) => {
        const apiPlan = planByTier[id];
        console.log('tapped plan:', id, '| action:', apiPlan?.action, '| planByTier keys:', Object.keys(planByTier));
        if (!apiPlan) return;
        //   if (apiPlan.action === 'current') {
        //     Linking.openURL('https://apps.apple.com/account/subscriptions');
        //     return;
        // }
        if (
            apiPlan.action === 'disabled' ||
            apiPlan.action === 'locked' ||
            apiPlan.action === 'hidden'
        ) {
            setModalPlanId(id);
            setModalAction(apiPlan.action as ModalActionType);
            return;
        }

        setSelected(id);
    };

    const handleContinue = async () => {
        const apiPlan = planByTier[selected];
        if (!apiPlan) return;

        if (apiPlan.action !== 'subscribe' && apiPlan.action !== 'upgrade' && apiPlan.action !== 'current') {
            setModalPlanId(selected);
            setModalAction(apiPlan.action as ModalActionType);
            return;
        }
        // ✅ Your current plan: manage it at Apple, do not "buy" it (audit #17).
        if (apiPlan.action === 'current') {
            Linking.openURL(MANAGE_SUBSCRIPTIONS_URL);
            return;
        }
        // ✅ Paid and still being activated (audit #4): a second purchase now is
        // the double charge the user does not want.
        if (paymentPending) {
            Alert.alert(t('membership:paymentPending.title'), t('membership:paymentPending.message'));
            return;
        }
        console.log("calling the request");
        console.log("requestdata", apiPlan.product_id);
        try {
            pendingProductIdRef.current = apiPlan.product_id ?? null;
            await requestPurchase({
                request: {
                    apple: { sku: apiPlan.product_id },
                },
                // 'subs' is right for the three tiers this button sells. The
                // activation never comes through here - it has its own button.
                type: 'subs',
            });

        } catch (error: any) {
            const message = error?.message ?? '';
            if (message.includes('cancelled') || message.includes('canceled')) {
                console.log('ℹ️ User cancelled purchase - no action needed');
                return;
            }
            console.error('❌ Purchase request failed:', error);
        }
    };

    useEffect(() => {
        if (!purchaseResult) return;

        // Fires only on a CONFIRMED result — a cancelled or failed purchase
        // never reaches this effect, so the count is real conversions.
        void analyticsService.logSubscriptionPurchased(
            pendingProductIdRef.current ?? 'unknown',
        );
        pendingProductIdRef.current = null;

        navigation.replace('OwnProfile', {
            customer_app_id: customerAppIdRef.current ?? null,
            fromEdit: true,
        });
        resetPurchase();
    }, [purchaseResult]);

    // The activation is a CONSUMABLE: bought on its own button, with
    // type 'in-app' rather than 'subs', and never joined to `selected` - the
    // bottom CTA reads "Continue with <plan>", which would be wrong for a
    // one-off. It stays buyable however many are already held, which is what
    // the backend returns (action is always 'subscribe' for tier 'single').
    const getActivationPrice = (): string | null => {
        if (!singlePlan) return null;
        const storePrice = storeProducts[singlePlan.product_id];
        if (!storePrice) return null;
        const currentLang = i18n.language?.split('-')[0];
        return currentLang === 'fr' ? storePrice : formatPriceSymbolFirst(storePrice);
    };

    // ✅ Why the activation cannot be bought right now, if it cannot
    // (audit #2, #4, #16) - see iapPurchaseFlow.activationBuyBlock.
    const activationBlock = activationBuyBlock({
        busy: purchaseLoading || purchaseButtonLoading,
        unconfirmed: unconfirmedPayment,
        paymentPending,
        action: singlePlan?.action,
        // re-audit PN1: StoreKit not yet asked whether a paid activation is still open
        checking: checkingStore,
    });

    // ✅ The banner's "Check again now" answers (re-audit PN6).
    const handleRetryUnconfirmed = async () => {
        const still = await retryUnconfirmed();
        Alert.alert(
            t(still ? 'membership:unconfirmed.retryStillTitle' : 'membership:unconfirmed.retryDoneTitle'),
            t(still ? 'membership:unconfirmed.retryStillMessage' : 'membership:unconfirmed.retryDoneMessage')
        );
    };

    const handleBuyActivation = async () => {
        if (!singlePlan) return;
        if (activationBlock === 'action') {
            // The backend does not sell it to this account (e.g. 'hidden' for a
            // web member): explain, as a plan card does, instead of buying.
            setModalPlanId(null);
            setModalAction(singlePlan.action as ModalActionType);
            return;
        }
        if (activationBlock === 'unconfirmed') {
            Alert.alert(t('membership:unconfirmed.title'), t('membership:unconfirmed.message'));
            return;
        }
        if (activationBlock === 'pending') {
            Alert.alert(t('membership:paymentPending.title'), t('membership:paymentPending.message'));
            return;
        }
        if (activationBlock === 'busy' || activationBlock === 'checking') return;
        try {
            pendingProductIdRef.current = singlePlan.product_id ?? null;
            await requestPurchase({
                request: {
                    apple: { sku: singlePlan.product_id },
                },
                type: 'in-app',
            });
        } catch (error: any) {
            const message = error?.message ?? '';
            if (message.includes('cancelled') || message.includes('canceled')) {
                return;
            }
            console.error('Activation purchase failed:', error);
        }
    };

    const handleConfirmUpgrade = () => {
        if (modalPlanId) setSelected(modalPlanId);
        setModalAction(null);
        setModalPlanId(null);
    };

    const closeModal = () => {
        setModalAction(null);
        setModalPlanId(null);
    };

    const isContinueDisabled = (() => {
        const apiPlan = planByTier[selected];
        if (!apiPlan) return true;
        return apiPlan.action !== 'subscribe' && apiPlan.action !== 'upgrade' && apiPlan.action !== 'current';
    })();

    // Livio Pro and Unlimited left sale on 2026-11-10 (oc_membership.sale_disabled):
    // the backend then returns no subscription tier, and the parts of this
    // screen that only make sense for a subscription stay hidden - the
    // "Continue with" bar, the "Just one race?" divider, the yearly-renewal
    // note. Restore and the subscription info stay for existing subscribers.
    // Hide only: no text on this screen was changed.
    const sellsSubscriptions = visibleTiers.length > 0;

    const getBannerText = (): string => {
        if (!plansData) return t('membership:infoBanner.text') as string;
        const { has_membership, source, status, sessions_remaining } = plansData.entitlement;
        // ✅ Paid, being activated (audit #4) - it read "no membership" here.
        if (paymentPending) return t('membership:infoBanner.paymentPending') as string;
        if (status === 'grace') return t('membership:infoBanner.grace') as string;
        if (!has_membership) return t('membership:infoBanner.text') as string;
        if (source === 'web') return t('membership:infoBanner.webMembership') as string;
        if (sessions_remaining === null) return t('membership:infoBanner.hasSessionsLeft', { count: '∞' } as any) as string;
        if (sessions_remaining > 0) return t('membership:infoBanner.hasSessionsLeft', { count: sessions_remaining } as any) as string;
        return t('membership:infoBanner.noSessionsLeft') as string;
    };

    const renderPlanCard = (id: PlanId) => {
        const plan = getPlan(id);
        const isSelected = selected === id;
        const sessionsBadge = (
            <View style={[styles.sessionsBadge, isSelected && styles.sessionsBadgeLime]}>
                <Text
                    style={[
                        styles.sessionsBadgeText,
                        isSelected && styles.sessionsBadgeTextSelected,
                    ]}
                    numberOfLines={1}
                >
                    {getSessionsLabel(id)}
                </Text>
            </View>
        );
        return (
            <TouchableOpacity
                key={id}
                activeOpacity={0.85}
                onPress={() => handlePlanPress(id)}
                style={[styles.card, isSelected ? styles.cardSelected : styles.cardUnselected]}
                accessibilityRole="button"
                accessibilityState={{ selected: isSelected }}
                // getPriceLabel is null until StoreKit answers, and interpolating it
                // straight in made the card announce "PRO, null / year". Dropping the
                // empty part reads correctly in both states.
                accessibilityLabel={[plan.name, getPriceLabel(id), plan.period]
                    .filter(Boolean)
                    .join(', ')}
            >
                {!!plan.popularLabel && (
                    <View style={styles.popularBadge}>
                        <Text style={styles.popularBadgeText}>{plan.popularLabel}</Text>
                    </View>
                )}

                {isSelected && (
                    <View style={styles.checkCircle}>
                        <Ionicons name="checkmark" size={11} color={palette.navy} />
                    </View>
                )}

                <View style={styles.planRow}>
                    <Text style={[styles.planName, badgeOwnLine && styles.planNameShrink, isSelected && styles.textLight]}>
                        {plan.name}
                    </Text>
                    {!badgeOwnLine && sessionsBadge}
                    <View style={styles.spacer} />
                    {/* Name, badge and price stay on ONE row — see the layout note in
                        membershipPlans.styles.ts: stacking the price pushes the App
                        Review 3.1.2 disclosures off the bottom of the screen.
                        The null check is master's: the figure is not known until
                        StoreKit answers, and a hardcoded price that disagrees with
                        the store is an App Review rejection. The spinner is white on
                        a selected card, which is navy — master's `COLORS.navy` here
                        would have been invisible, and its `styles.periodLight` does
                        not exist on this branch (the token is `mutedLight`). */}
                    {getPriceLabel(id) !== null ? (
                        <Text style={[styles.price, isSelected && styles.textLight]} numberOfLines={1}>
                            {getPriceLabel(id)}
                        </Text>
                    ) : (
                        <ActivityIndicator
                            size="small"
                            color={isSelected ? COLORS.white : COLORS.darkText}
                        />
                    )}
                    <Text
                        style={[styles.period, isSelected && styles.mutedLight]}
                        numberOfLines={1}
                    >
                        {plan.period}
                    </Text>
                </View>
                {badgeOwnLine && <View style={styles.sessionsBadgeLine}>{sessionsBadge}</View>}

                <View style={styles.featuresWrapper}>
                    {plan.features.map((feature, idx) => (
                        <View key={idx} style={styles.featureRow}>
                            <Ionicons name="checkmark" size={14} color={palette.lime} />
                            <Text
                                style={[styles.featureText, isSelected && styles.mutedLight]}
                            >
                                {feature}
                            </Text>
                        </View>
                    ))}
                </View>
            </TouchableOpacity>
        );
    };

    if (loadingPlans || loadingPrices) {
        return (
            <SafeAreaView style={commonStyles.container} edges={safeEdges}>
                <AppHeader title={t('common:band.membership')} showBack />
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                    <ActivityIndicator size="large" color={palette.navy} />
                </View>
            </SafeAreaView>
        );
    }

    if (plansError) {
        return (
            <SafeAreaView style={commonStyles.container} edges={safeEdges}>
                <AppHeader title={t('common:band.membership')} showBack />
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 }}>
                    <Text style={[styles.headerSubtitle, { textAlign: 'center', marginBottom: 16 }]}>
                        {plansError}
                    </Text>
                    <Button
                        label={t('membership:retry') as string}
                        onPress={refetchPlans}
                        fullWidth={false}
                    />
                </View>
            </SafeAreaView>
        );
    }

    return (
        // No 'bottom' edge here: the checkout bar below pads the bottom inset
        // itself (white to the screen edge). Both padded it - 34+34+20pt under
        // the button in portrait, 21+21+20 in landscape (audit 2026-10-23).
        <SafeAreaView style={commonStyles.container} edges={safeEdges.filter((e) => e !== 'bottom')}>
            {/* The screen name now lives in the header's lime band, so
                membership:header.label is no longer rendered here. */}
            <AppHeader title={t('common:band.membership')} showBack />

            <ScrollView
                style={styles.scroll}
                contentContainerStyle={[styles.scrollContent, {
                    // notch inset ADDED to the 20pt gutter: paddingLeft/Right beat
                    // paddingHorizontal, so a bare {paddingLeft: 0} removed it
                    paddingLeft: space.xl + sidePadding.paddingLeft,
                    paddingRight: space.xl + sidePadding.paddingRight,
                    // No "Continue with" bar (nothing but the one-off for sale):
                    // the bar carried the bottom inset, so the scroll takes it.
                    ...(sellsSubscriptions ? null : { paddingBottom: space.xl + insets.bottom }),
                }]}
                showsVerticalScrollIndicator={false}
            >
                <Text style={styles.headerTitle}>{t('membership:header.title')}</Text>
                <Text style={styles.headerSubtitle}>{t('membership:header.subtitle')}</Text>

                <View style={styles.infoBanner}>
                    <Ionicons name="information-circle-outline" size={16} color={COLORS.infoText} />
                    <Text style={styles.infoBannerText}>
                        {getBannerText()}
                    </Text>
                </View>

                {/* ✅ Apple charged, our server has not confirmed it yet (audit #2):
                    say so, offer a retry, and do NOT offer to buy again. */}
                {unconfirmedPayment && (
                    <View style={styles.infoBanner}>
                        <Ionicons name="time-outline" size={16} color={COLORS.infoText} />
                        {/* ✅ minWidth 0: the text column shrinks beside the icon (fr / nl
                            at 320pt). The retry link is one ~18pt text line: hitSlop makes
                            it a 44pt target without making the banner taller, and
                            flex-start keeps taps beside the words off it (layout audit 2026-11-26). */}
                        <View style={{ flex: 1, minWidth: 0 }}>
                            <Text style={styles.infoBannerText}>
                                {t('membership:unconfirmed.banner')}
                            </Text>
                            <TouchableOpacity
                                onPress={handleRetryUnconfirmed}
                                disabled={retryingUnconfirmed}
                                accessibilityRole="button"
                                accessibilityState={{ busy: retryingUnconfirmed, disabled: retryingUnconfirmed }}
                                style={{ alignSelf: 'flex-start', marginTop: space.xs }}
                                hitSlop={{ top: 13, bottom: 13, left: 8, right: 8 }}
                            >
                                {retryingUnconfirmed ? (
                                    <ActivityIndicator size="small" color={COLORS.infoText} />
                                ) : (
                                    <Text style={[styles.infoBannerText, { textDecorationLine: 'underline' }]}>
                                        {t('membership:unconfirmed.retry')}
                                    </Text>
                                )}
                            </TouchableOpacity>
                        </View>
                    </View>
                )}

                {visibleTiers.map(renderPlanCard)}

                {singlePlan && (
                    <>
                        {sellsSubscriptions && (
                            <View style={styles.activationDivider}>
                                <View style={styles.activationDividerLine} />
                                <Text style={styles.activationDividerText}>
                                    {t('membership:activation.dividerLabel')}
                                </Text>
                                <View style={styles.activationDividerLine} />
                            </View>
                        )}

                        {/* ✅ Only the one-off for sale: no divider above, so the card
                            keeps the plan cards' gap under the banner (2026-12-18). */}
                        <View style={[styles.activationCard, !sellsSubscriptions && styles.activationCardAlone]}>
                            <View style={styles.activationTopRow}>
                                <Text style={styles.activationName}>
                                    {t('membership:activation.name')}
                                </Text>
                                {getActivationPrice() !== null ? (
                                    <Text style={styles.activationPrice}>
                                        {getActivationPrice()}
                                    </Text>
                                ) : (
                                    <ActivityIndicator size="small" color={COLORS.darkText} />
                                )}
                            </View>

                            <Text style={styles.activationDescription}>
                                {t('membership:activation.description')}
                            </Text>
                            <Text style={styles.activationNote}>
                                {t('membership:activation.note')}
                            </Text>
                            {/* ✅ Buy stays blocked until StoreKit has been read (second audit
                                PYC); when it cannot be, say so instead of a dead button. */}
                            {storeUnavailable && activationBlock === 'checking' && (
                                <Text style={styles.activationNote}>
                                    {t('membership:activation.storeUnavailable')}
                                </Text>
                            )}

                            <TouchableOpacity
                                // ✅ Dimmed whenever it cannot buy (layout audit 2026-11-26): a
                                // disabled TouchableOpacity looks exactly like a live one, so
                                // the busy state was invisible. Same as accessibilityState below.
                                style={[styles.activationBuyButton, activationBlock !== null && { opacity: 0.5 }]}
                                activeOpacity={0.85}
                                onPress={handleBuyActivation}
                                // purchaseButtonLoading too: it is on from the tap until Apple
                                // answers. purchaseLoading alone only came on AFTER Apple
                                // confirmed, so the button stayed live while the sheet opened
                                // and a second tap bought a second activation (support
                                // 2026-11-26, 22 double charges). The hook also refuses a second
                                // request (tryBeginPurchase) - this is the visible half.
                                // ✅ Only 'busy' and 'checking' (StoreKit not asked yet, re-audit PN1)
                                // disable the press; the other blocks (unconfirmed,
                                // pending, not sold to this account) answer the tap with why.
                                disabled={activationBlock === 'busy' || activationBlock === 'checking'}
                                accessibilityState={{ disabled: activationBlock !== null, busy: purchaseButtonLoading }}
                            >
                                <Text style={styles.activationBuyText}>
                                    {t('membership:activation.buy')}
                                </Text>
                            </TouchableOpacity>
                        </View>
                    </>
                )}

                {sellsSubscriptions && (
                    <Text style={styles.footerNote}>
                        {t('membership:footerNote')}
                    </Text>
                )}

                {/* ✅ Subscription info + required legal links */}
                <Text style={styles.subscriptionInfoText}>
                    {t('membership:subscriptionInfo')}
                </Text>

                {/* ✅ Not during a purchase either (audit #15). */}
                <TouchableOpacity
                    onPress={restorePurchases}
                    disabled={restoreLoading || purchaseLoading || purchaseButtonLoading}
                    style={styles.restoreButton}
                >
                    {restoreLoading ? (
                        <ActivityIndicator size="small" color={COLORS.darkText} />
                    ) : (
                        <Text style={styles.restoreButtonText}>
                            {t('membership:restorePurchases')}
                        </Text>
                    )}
                </TouchableOpacity>

                <View style={styles.legalLinksRow}>
                    <TouchableOpacity onPress={() => Linking.openURL(getLegalUrls().privacy)}>
                        <Text style={styles.legalLinkText}>
                            {t('membership:legal.privacy')}
                        </Text>
                    </TouchableOpacity>

                    <Text style={styles.legalLinkSeparator}>  •  </Text>

                    <TouchableOpacity onPress={() => Linking.openURL(getLegalUrls().terms)}>
                        <Text style={styles.legalLinkText}>
                            {t('membership:legal.terms')}
                        </Text>
                    </TouchableOpacity>
                </View>
            </ScrollView>

            {/* The bottom inset once (the SafeAreaView above has no bottom
                edge), and the button clear of the notch in landscape (0 in
                portrait). */}
            {sellsSubscriptions && (
                <View style={[styles.ctaWrapper, {
                    paddingBottom: insets.bottom + 20,
                    paddingLeft: space.xl + sidePadding.paddingLeft,
                    paddingRight: space.xl + sidePadding.paddingRight,
                }]}>
                    <Button
                        label={t('membership:cta.continueWith', { planName: getPlan(selected).name })}
                        onPress={handleContinue}
                        disabled={isContinueDisabled}
                        loading={purchaseButtonLoading}
                        icon="chevron-forward"
                        iconPosition="trailing"
                    />
                </View>
            )}

            <MembershipPlanModel
                visible={modalAction !== null}
                actionType={modalAction}
                title={modalAction ? (t(`membership:actionModal.${modalAction}.title`) as string) : ''}
                description={
                    modalAction
                        ? (t(`membership:actionModal.${modalAction}.description`, {
                            planName: modalPlanId ? getPlan(modalPlanId).name : '',
                            count: plansData?.entitlement.sessions_remaining ?? 0,
                        }) as string)
                        : ''
                }
                confirmLabel={modalAction ? (t(`membership:actionModal.${modalAction}.confirm`) as string) : ''}
                onClose={closeModal}
                onConfirm={handleConfirmUpgrade}
            />

            <PurchaseStatusModal
                visible={purchaseLoading || !!purchaseError}
                status={purchaseLoading ? 'processing' : 'error'}
                // ✅ Our own copy for "charged, not confirmed" (audit #2): the raw
                // code ("network_error") and "please try again" made people buy twice.
                errorMessage={
                    purchaseError === PURCHASE_UNCONFIRMED
                        ? t('membership:purchase.unconfirmedBody')
                        : purchaseError === PURCHASE_OTHER_ACCOUNT
                            ? t('membership:purchase.otherAccountBody')
                            : purchaseError === PURCHASE_CREDITED_OTHER
                                ? t('membership:purchase.creditedOtherBody')
                                : purchaseError === PURCHASE_SANDBOX_REFUSED
                                    ? t('membership:purchase.errorBody')
                                    : purchaseError
                }
                onClose={resetPurchase}
            />
        </SafeAreaView>
    );
};

export default MembershipPlansScreen;