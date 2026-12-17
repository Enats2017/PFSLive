import React from 'react';
import { View, Text, TouchableOpacity, ScrollView } from 'react-native';
import { Image } from 'expo-image';
import { useTranslation } from 'react-i18next';
import { Ionicons } from '@expo/vector-icons';
import { commonStyles, palette, fonts, space } from '../../styles/common.styles';
import { resultInfoStyles } from '../../styles/resultDetails.styles';
import { RunnerInfo, RaceInfo } from '../../services/resultDetailsService';
import { resultListStyle } from '../../styles/ResultList.styles';
import { SvgUri } from 'react-native-svg';
import { getImageUrl } from '../../constants/config';
import { stripWavePrefix } from '../../utils/waveLabel';
import { teamMembersLine } from '../../utils/teamMembers';

interface RunnerInfoProps {
    runnerInfo?: RunnerInfo;
    raceInfo?: RaceInfo;
    showUtmbIndex?: boolean;
    liveTrackingActivated?: number;
    isFollowing?: boolean;
    onMapPress?: () => void;
}

const getInitials = (name?: string): string => {
    if (!name) return '?';
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0][0].toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
};

const RunnerInfoTab: React.FC<RunnerInfoProps> = ({ runnerInfo, raceInfo, showUtmbIndex, liveTrackingActivated,isFollowing,onMapPress}) => {
    const { t } = useTranslation('resultdetails');
    const initials = getInitials(runnerInfo?.name);

    // ✅ Teams (duo up to 5, utils/teamMembers). There is no is_duo flag — a team
    // is simply an entrant RR sent member names for. Solo entrants get '', so
    // teamMembers stays empty and the line below never renders, leaving their
    // card exactly as before.
    const teamMembers = teamMembersLine(runnerInfo);

    // ✅ Check if UTMB index exists, is not empty, and is not 0
    const hasUtmbIndex = runnerInfo?.utmb_index &&
        runnerInfo.utmb_index.trim() !== '' &&
        runnerInfo.utmb_index !== '0' &&
        Number(runnerInfo.utmb_index) !== 0;

        const showMapButton = liveTrackingActivated === 1 && !!isFollowing;

    return (
        // Every other tab lays its cards out in a padded scroll view
        // (`scrollContent`). This one used a bare container with an 8pt inline
        // margin, so the About card ran to the screen edges while the Results
        // and Checkpoints cards beside it were inset 20.
        <ScrollView
            contentContainerStyle={resultInfoStyles.scrollContent}
            showsVerticalScrollIndicator={false}
        >
            <View style={resultInfoStyles.card}>

                <View style={resultInfoStyles.identityBlock}>
                    {runnerInfo?.profile_picture ? (
                        <Image
                            source={{ uri: getImageUrl(runnerInfo?.profile_picture) || undefined }}
                            cachePolicy="memory-disk"
                            style={resultInfoStyles.avatarCircle}
                        />
                    ) : (
                        <View style={resultInfoStyles.initials}>
                            <Text style={resultInfoStyles.initialsText}>
                                {initials}
                            </Text>
                        </View>
                    )}

                    <Text style={resultInfoStyles.identityName} numberOfLines={2}>
                        {runnerInfo?.name ?? '—'}
                    </Text>

                    {/* Teams (duo up to 5): identityName above is the TEAM name,
                        these are its members (no line limit: the API caps a team at 5). Unlabelled, matching ParticipantCard on
                        this branch. Above identityRow, not inside it - that row
                        is flexDirection:'row' and would put the names on the
                        same line as the flag and country. */}
                    {teamMembers ? (
                        <Text style={resultInfoStyles.identityTeam}>
                            {teamMembers}
                        </Text>
                    ) : null}

                    <View style={resultInfoStyles.identityRow}>
                        {runnerInfo?.nation_flag ? (
                            <SvgUri
                                width={28}
                                height={20}
                                uri={runnerInfo.nation_flag}
                            />
                        ) : (
                            <Text>🏳️</Text>
                        )}
                        <Text
                            style={[resultListStyle.statVal, { flexShrink: 1, maxWidth: '100%' }]}
                            numberOfLines={1}
                        >
                            {runnerInfo?.nation || '—'}
                        </Text>
                    </View>
                </View>

                {/* <View style={resultInfoStyles.row}>
                    <View style={resultInfoStyles.col}>
                        <Text style={resultInfoStyles.rowLabel}>{t('runnerInfo.club')}</Text>
                        <Text style={resultInfoStyles.rowLabel}>
                            {runnerInfo?.club || '—'}
                        </Text>
                    </View>

                    <View style={resultInfoStyles.colDivider} />

                    <View style={resultInfoStyles.col}>
                        <Text style={resultInfoStyles.rowLabel}>{t('runnerInfo.category')}</Text>
                        <Text style={resultInfoStyles.rowValue}>
                            {runnerInfo?.category_name || '—'}
                        </Text>
                    </View>
                </View> */}

                <View style={resultInfoStyles.statDividerRow}>
                    {showUtmbIndex && hasUtmbIndex && (
                        <>
                            {/* paddingHorizontal space.xs (was space.md, from `col`): the
                                UTMB + INDEX badge is ~108pt and the column left it
                                ~99pt at 320pt. The badge may also wrap its tag under
                                "UTMB" with larger iOS text instead of overflowing. */}
                            <View style={[resultInfoStyles.col, { paddingHorizontal: space.xs }]}>
                                <View style={[resultInfoStyles.utmbIndexBadge, { flexWrap: 'wrap', justifyContent: 'center', maxWidth: '100%' }]}>
                                    <Text style={resultInfoStyles.utmbText}>
                                        UTMB
                                    </Text>

                                    <View style={resultInfoStyles.utmbIndexTag}>
                                        <Text style={resultInfoStyles.utmbIndexText}>
                                            {t('runnerInfo.utmbIndex')}
                                        </Text>
                                    </View>
                                </View>

                                <Text style={resultInfoStyles.rowValue}>
                                    {runnerInfo.utmb_index}
                                </Text>
                            </View>

                            <View style={resultInfoStyles.colDivider} />
                        </>
                    )}
                    <View
                        style={[
                            resultInfoStyles.col,
                            // same inset as the UTMB column beside it, so both stay equal
                            { gap: space.sm, paddingHorizontal: space.xs },
                            !showUtmbIndex && resultInfoStyles.singleColumn,
                        ]}
                    >
                        <Text style={resultInfoStyles.rowLabel}>
                            {t('runnerInfo.category')}
                        </Text>

                        <Text style={resultInfoStyles.rowValue}>
                            {runnerInfo?.category_name || '—'}
                        </Text>
                    </View>
                </View>
            </View>

            {!!raceInfo && (
                <View style={resultInfoStyles.card}>
                    <Text style={resultInfoStyles.sectionLabel}>{t('runnerInfo.thisRace')}</Text>

                    <View style={resultInfoStyles.bibCard}>
                        <Text style={resultInfoStyles.rowLabel}>{t('raceInfo.raceTime')}</Text>
                        <Text style={resultInfoStyles.rowValue}>{raceInfo.time || '—'}</Text>
                    </View>

                    <View style={resultInfoStyles.bibCard}>
                        <Text style={resultInfoStyles.rowLabel}>{t('raceInfo.scratchPosition')}</Text>
                        <Text style={resultInfoStyles.rowValue}>
                            {raceInfo.position
                                ? (raceInfo.position_total
                                    ? `${raceInfo.position} / ${raceInfo.position_total}`
                                    : raceInfo.position)
                                : '—'}
                        </Text>
                    </View>

                    {!!raceInfo.wave && (
                        <View style={resultInfoStyles.bibCard}>
                            <Text style={[resultInfoStyles.rowLabel, resultInfoStyles.rowLabelFixed]}>{t('raceInfo.wavelabel')}</Text>
                            {/* as RaceInfoTab: value only, wraps right-aligned (a long
                                wave pushed past the card edge at 320pt) */}
                            <Text style={[resultInfoStyles.rowValue, resultInfoStyles.rowValueEnd]}>{stripWavePrefix(raceInfo.wave)}</Text>
                        </View>
                    )}
                </View>
            )}

            {/* 28_RunnerInfo.png closes with a career card. It only exists for a
                runner linked to a Livio account - an unlinked bib has no history
                to count, and the API sends 0. Podiums stays a dash: finishing
                positions live in the partner results feed, not in our tables. */}
            {!!runnerInfo?.races && (
                <View style={resultInfoStyles.card}>
                    <Text style={resultInfoStyles.sectionLabel}>{t('runnerInfo.career')}</Text>

                    <View style={resultInfoStyles.bibCard}>
                        <Text style={resultInfoStyles.rowLabel}>{t('runnerInfo.races')}</Text>
                        <Text style={resultInfoStyles.rowValue}>{runnerInfo.races}</Text>
                    </View>

                    {!!runnerInfo.career_distance && (
                        <View style={resultInfoStyles.bibCard}>
                            <Text style={resultInfoStyles.rowLabel}>
                                {t('runnerInfo.totalDistance')}
                            </Text>
                            <Text style={resultInfoStyles.rowValue}>
                                {runnerInfo.career_distance} {t('units.km')}
                            </Text>
                        </View>
                    )}

                    <View style={resultInfoStyles.bibCard}>
                        <Text style={resultInfoStyles.rowLabel}>{t('runnerInfo.podiums')}</Text>
                        <Text style={resultInfoStyles.rowValue}>
                            {typeof runnerInfo.podiums === 'number' ? runnerInfo.podiums : '—'}
                        </Text>
                    </View>
                </View>
            )}

            <View>
                {showMapButton && (
                    <TouchableOpacity
                        style={[commonStyles.primaryButton,{gap: space.md, justifyContent: 'center', alignItems: 'center'}]}
                        onPress={onMapPress}
                        activeOpacity={0.8}
                    >
                        {/* surface, not fill — fill is a background token and
                            read a shade off against primaryButtonText's white. */}
                        <Ionicons name="map-outline" size={18} color={palette.surface} />
                        <Text style={commonStyles.primaryButtonText}>
                            {t('runnerInfo.viewOnMap')}
                        </Text>
                    </TouchableOpacity>
                )}
            </View>
        </ScrollView>
    );
};

export default RunnerInfoTab;