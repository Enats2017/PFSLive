import React, { useState, useMemo } from 'react';
import { View, Text, TouchableOpacity, Linking, Alert, Platform, ScrollView, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AidStationMapMarker } from '../../types/liveTracking';
import { liveTrackingStyles } from '../../styles/liveTracking.styles';
import { palette, fonts, space } from '../../styles/common.styles';
import { getFeatureIcon } from '../../utils/featureIcons';

// GPX <wpt> descriptions arrive as HTML (RouteYou exports use <br/>, <p>, <ul>/<li>,
// <a href>, &#13;, &amp;, …). React Native <Text> can't render markup, so we flatten
// it to readable plain text: block tags become line breaks / bullets, every other tag
// is stripped, and the handful of entities GPX uses are decoded. Defensive against
// both real tags (already entity-decoded server-side) and any leftover &lt; encoding.
const stripHtml = (raw?: string | null): string => {
    if (!raw) return '';
    let s = String(raw);
    s = s.replace(/<\s*br\s*\/?>/gi, '\n');                       // <br> → newline
    s = s.replace(/<\/\s*(p|div|h[1-6]|li|ul|ol|tr)\s*>/gi, '\n'); // block close → newline
    s = s.replace(/<\s*li[^>]*>/gi, '\u2022 ');                   // <li> → bullet
    s = s.replace(/<[^>]+>/g, '');                                // strip remaining tags
    s = s.replace(/&lt;/g, '<')
         .replace(/&gt;/g, '>')
         .replace(/&quot;/g, '"')
         .replace(/&#39;/g, "'")
         .replace(/&nbsp;/g, ' ')
         .replace(/&#13;/g, '')
         .replace(/&amp;/g, '&');                                 // decode &amp; last
    s = s.replace(/[ \t]+/g, ' ')
         .replace(/ *\n */g, '\n')
         .replace(/\n{3,}/g, '\n\n')
         .trim();
    return s;
};

// Show the Read more / less toggle only when the text is long enough to be clipped.
const LONG_DESC_CHARS = 140;

interface AidStationPopupProps {
    station: AidStationMapMarker;

    onClose: () => void;
    /**
     * Landscape: the overlay covers the whole screen (rendered at the screen's
     * root), so it keeps the card clear of the safe-area insets itself.
     */
    fullScreen?: boolean;
}

export const AidStationPopup: React.FC<AidStationPopupProps> = ({
    station,
    onClose,
    fullScreen,
}) => {
    const { t } = useTranslation(['livetracking', 'common']);
    const insets = useSafeAreaInsets();
    const features = station.features ?? [];

    // Clean the HTML description once per station, and gate the expand toggle.
    const description = useMemo(() => stripHtml(station.description), [station.description]);
    const isLongDesc = description.length > LONG_DESC_CHARS;
    const [descExpanded, setDescExpanded] = useState(false);

    const openDirections = async () => {
        const lat = station.lat;
        const lon = station.lon;
        const appleMapsUrl = `https://maps.apple.com/?daddr=${lat},${lon}&dirflg=d`;
        const googleMapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=driving`;

        if (Platform.OS === 'ios') {
            Alert.alert(
                t('livetracking:openDirections'),
                t('livetracking:chooseMapApp'),
                [
                    {
                        text: 'Apple Maps',
                        onPress: () => Linking.openURL(appleMapsUrl),
                    },
                    {
                        text: 'Google Maps',
                        onPress: () => Linking.openURL(googleMapsUrl),
                    },
                    {
                        text: t('common:buttons.cancel'),
                        style: 'cancel',
                    },
                ]
            );
        } else {
            Linking.openURL(googleMapsUrl);
        }
    };

    return (
        <View style={[liveTrackingStyles.popupOverlay, fullScreen && {
            paddingTop: insets.top, paddingBottom: insets.bottom,
            paddingLeft: insets.left, paddingRight: insets.right,
        }]}>
            {/* Backdrop tap closes (there was no way to dismiss except the X) */}
            <TouchableOpacity style={StyleSheet.absoluteFill} activeOpacity={1} onPress={onClose} />
            {/* popup has maxHeight '90%' of the map overlay and the body scrolls:
                the card was taller than the map area (~96pt in landscape), so
                the X went above the overlay — untappable on Android, and
                Get directions was off the bottom (audit 2026-10-22). */}
            <View style={[liveTrackingStyles.popup, fullScreen && liveTrackingStyles.popupFullScreen]}>
                <TouchableOpacity style={liveTrackingStyles.popupCloseBtn} onPress={onClose}>
                    <Ionicons name="close" size={24} color={palette.textBody} />
                </TouchableOpacity>

                <ScrollView
                    style={liveTrackingStyles.popupBody}
                    bounces={false}
                    nestedScrollEnabled
                    showsVerticalScrollIndicator={false}
                >
                    <View style={liveTrackingStyles.aidStationHeader}>
                        <View style={liveTrackingStyles.aidStationIconCircle}>
                            <Ionicons name="restaurant" size={24} color={palette.surface} />
                        </View>

                        <View style={liveTrackingStyles.aidStationHeaderText}>
                            <Text style={liveTrackingStyles.aidStationName}>
                                {station.name || 'Aid Station'}
                            </Text>
                            <Text style={liveTrackingStyles.aidStationSubtitle}>
                                {t('livetracking:aidStation')}
                            </Text>
                        </View>

                    </View>

                    {/* ── Description (from GPX <wpt> <desc>) ─────────────────────
                        Sits right under the name. Collapsed to a few lines by
                        default; long text expands into a bounded, scrollable area so
                        the popup never grows past the screen. Hidden when empty
                        (e.g. Start/Finish or checkpoints without a description). */}
                    {description.length > 0 && (
                        <View style={{ paddingTop: 16, paddingBottom: 16 }}>
                            {descExpanded ? (
                                <ScrollView
                                    style={{ maxHeight: 180 }}
                                    nestedScrollEnabled
                                    showsVerticalScrollIndicator
                                >
                                    <Text style={{ fontFamily: fonts.body,
            fontSize: 14, lineHeight: 20, color: palette.textBody }}>
                                        {description}
                                    </Text>
                                </ScrollView>
                            ) : (
                                <Text
                                    style={{ fontFamily: fonts.body,
            fontSize: 14, lineHeight: 20, color: palette.textBody }}
                                    numberOfLines={4}
                                >
                                    {description}
                                </Text>
                            )}

                            {isLongDesc && (
                                <TouchableOpacity
                                    onPress={() => setDescExpanded(v => !v)}
                                    style={{ marginTop: 8 }}
                                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                >
                                    <Text style={{ fontFamily: fonts.bodySemi,
            fontSize: 13, color: palette.navy }}>
                                        {descExpanded ? t('livetracking:readLess') : t('livetracking:readMore')}
                                    </Text>
                                </TouchableOpacity>
                            )}
                        </View>
                    )}

                    <View style={liveTrackingStyles.popupSection}>
                        <View style={liveTrackingStyles.aidStationInfoRow}>
                            <Ionicons name="location-outline" size={18} color={palette.textBody} />
                            <Text style={liveTrackingStyles.popupLabel}>
                                {t('livetracking:distance')}:
                            </Text>
                            <Text style={liveTrackingStyles.popupValue}>
                                {station.distance_km?.toFixed(1) || '0.0'} km
                            </Text>
                        </View>
                        <View style={liveTrackingStyles.aidStationInfoRow}>
                            <Ionicons name="trending-up-outline" size={18} color={palette.textBody} />
                            <Text style={liveTrackingStyles.popupLabel}>
                                {t('livetracking:elevation')}:
                            </Text>
                            <Text style={liveTrackingStyles.popupValue}>
                                {station.ele ? Math.round(station.ele) : 0} m
                            </Text>
                        </View>
                        {features.length > 0 && (
                            <View style={{ paddingTop: 8 }}>
                                <Text style={{
                                    fontFamily: fonts.bodySemi,
            fontSize: 12,
                                    color: palette.textMuted,
                                    letterSpacing: 0.6,
                                    textTransform: 'uppercase',
                                    marginBottom: 8,
                                }}>
                                    {t('livetracking:availableServices')}
                                </Text>
                                <View style={{ flexDirection: 'row', gap: space.sm, flexWrap: 'wrap' }}>
                                    {features.map(feature => (
                                        <View key={feature}>
                                            <Ionicons
                                                name={getFeatureIcon(feature)}
                                                size={18}
                                                color={palette.textBody}
                                            />
                                        </View>
                                    ))}
                                </View>
                            </View>
                        )}
                    </View>

                    {!station.accessible_by_car && (
                        <View style={liveTrackingStyles.warningBox}>
                            <Ionicons name="car-outline" size={20} color={palette.warning} />
                            <Text style={liveTrackingStyles.warningText}>
                                {t('livetracking:noCarAccess')}
                            </Text>
                        </View>
                    )}
                    {station.accessible_by_car && (
                        <TouchableOpacity
                            style={liveTrackingStyles.directionsBtn}
                            onPress={openDirections}
                        >
                            <Ionicons name="navigate" size={20} color={palette.surface} />
                            <Text style={liveTrackingStyles.directionsBtnText}>
                                {t('livetracking:getDirections')}
                            </Text>
                        </TouchableOpacity>
                    )}
                    <View style={{
                        paddingTop: 12,
                        alignItems: 'flex-end',
                    }}>
                        <Text style={{ fontFamily: fonts.body,
            fontSize: 13, color: palette.textBody }}>
                            {t('livetracking:poweredBy')}{' '}
                            <Text style={{ fontFamily: fonts.bodySemi,
            fontSize: 14,
            color: palette.ink }}> {t('livetracking:livio')}</Text>
                        </Text>
                    </View>
                </ScrollView>
            </View>
        </View>
    );
};