import { API_CONFIG, getApiEndpoint, getDeviceId } from '../constants/config';
import { apiClient, AppError } from './api';
import { getCurrentLanguageId } from '../i18n';

// ── interfaces ─────────────────────────────────────────────

export interface CheckpointDetail {
    name: string;
    day_name: string;
    distance: string;
    segment_distance: string;
    race_time: string;
    actual_time: string;
    ranking: string;
    rank_gender: string;
    rank_agegroup: string;
    speed: string;
    pace: string;
    is_crossed: boolean;
    is_start: boolean;       // ✅ added
    is_finish: boolean;      // ✅ added
    elevation: string;       // ✅ added
    elevation_gain: string;  // ✅ added
    segment_elevation_gain: string;
    predicted_minutes: number | null;
    features?: string[];
    
}

export interface PreviousCp {
    name: string;
    day_name: string;
    actual_time: string;
    race_time: string;
}

export interface NextCp {
    name: string;
    day_name: string;
    predicted_time: string;
    predicted_minutes: number | null;
}

export interface ResultDetailEvent {
    product_app_id: number;
    race_name: string;
    product_option_value_app_id: number;
    distance_name: string;
    race_date: string;
    day_name: string;
    timezone: string;
    server_datetime: string;
    from_live: 0 | 1;
    race_status: string;   // ✅ added
    gpx_url: string; 
    show_utmb_index: 0|1

}

export interface RaceInfo {
    bib: string;
    name: string;
    gender: string;
    age: string;
    time: string;
    diff: string;
    position: string;
    participant_status: string;
    /** RR "Started" flag: true once the runner crossed the start line (participant_status stays 'not_started' until CP1). */
    has_started?: boolean;
    category_name: string;
    category_rank: string;
    gender_ranking: string;
    last_cp_distance: string;
    distance_completed: string;
    elevation_gain: string; 
    race_time_display: string;
    server_time: string;
    previous_cp: PreviousCp | null;
    next_cp: NextCp | null;
    live_tracking_activated: number;
    participant_app_id: number | null;
    customer_app_id: number | null;
    password_protected: 0 | 1;
    position_total?: string;
    category_rank_total?: string;
    gender_ranking_total?: string;
    wave: string;
    /** Average pace as "M:SS" per km, or '' when there is no finish time. */
    average_pace: string;
    /** How many of the field finished, and how many started. */
    finishers: number;
    field_size: number;
}

export interface RunnerInfo {
    bib: string;
    name: string;
    nation: string;
    nation_code: string;
    nation_flag: string;
    club: string;
    category_name: string;
    utmb_index: string;
    age: string;
    gender: string;
    profile_picture: string;
    /**
     * Career totals for the 28_RunnerInfo.png card, sent only for a runner
     * linked to a Livio account (0 otherwise). `podiums` is null until finish
     * positions are joined from the partner results feed - they are not in our
     * tables - so the row renders a dash.
     */
    races?: number;
    career_distance?: number;
    podiums?: number | null;
    // ✅ Teams (duo up to 5). `name` above is the TEAM name; these are its members.
    // Optional so a cached or older API response cannot break the screen, and
    // the API returns '' (never null) for solo entrants — so the block that
    // reads them fails closed and solo runners render exactly as before.
    name_participant_1?: string;
    name_participant_2?: string;
    // Teams of up to 5 (2026-12-17); see utils/teamMembers.
    name_participant_3?: string;
    name_participant_4?: string;
    name_participant_5?: string;
}

export interface ResultDetailResponse {
    event: ResultDetailEvent;
    race_info: RaceInfo;
    checkpoints: CheckpointDetail[];
    runner_info: RunnerInfo;
     location: null | object;
}

export interface ResultDetailParams {
    product_app_id: number;
    product_option_value_app_id: number;
    bib: string;
    from_live?: 0 | 1;
}

export const resultDetail = {
    getResultDetail: async (
        params: ResultDetailParams,
    ): Promise<ResultDetailResponse> => {
        try {
            // ✅ X-Device-Id: the rate limit is per PHONE when the server knows
            // it (ApiSecurity rate_scope_field), not per venue IP — 60 fans on
            // one race Wi-Fi each opening a runner used to lock the whole IP
            // out (app audit 2026-11-26). A header, not a body field, so the
            // server's response cache (keyed on the body) stays shared.
            const headers = { ...(await API_CONFIG.getHeaders()), 'X-Device-Id': await getDeviceId() };
            const language_id = getCurrentLanguageId();

            if (API_CONFIG.DEBUG) {
                console.log('📡 Fetching result detail:', {
                    product_app_id: params.product_app_id,
                    product_option_value_app_id: params.product_option_value_app_id,
                    bib: params.bib,
                    from_live: params.from_live ?? 0,
                });
            }

            // ── build request body ─────────────────────────
            const requestBody = {
                product_app_id: params.product_app_id,
                product_option_value_app_id: params.product_option_value_app_id,
                bib: params.bib,
                from_live: params.from_live ?? 0,
                language_id,
            };

            const response = await apiClient.post<ResultDetailResponse>(
                getApiEndpoint(API_CONFIG.ENDPOINTS.GET_RESULT_DETAIL),
                requestBody,
                {
                    headers,
                    timeout: API_CONFIG.TIMEOUT,
                },
            );

            const data = response.data;

            if (API_CONFIG.DEBUG) {
                console.log('✅ Result detail loaded:', {
                    bib: data.race_info?.bib,
                    name: data.race_info?.name,
                    checkpoints: data.checkpoints?.length,
                });
            }

            return data;

        } catch (error: any) {
            if (API_CONFIG.DEBUG) {
                console.error('❌ Result detail error:', error);
            }
            // ✅ Keep the AppError (app audit 2026-11-26): re-wrapping it in a
            // plain Error lost its type, so "bib not in RaceResult", an expired
            // session and "no connection" all read "Something went wrong — Try
            // again", with a retry that could never succeed for the first two.
            if (error instanceof AppError) throw error;
            throw new Error(
                error?.response?.data?.error ?? 
                error?.message ?? 
                'Failed to load result detail'
            );
        }
    },
};