import { API_CONFIG, getApiEndpoint, getDeviceId } from "../constants/config";
import { apiClient } from "./api";
import { getCurrentLanguageId } from "../i18n";

export interface RaceResult {
  position: string;
  bib: string;
  status: string
  name: string;
  club: string;
  gender: string;
  nation: string;
  nation_code: string;
  nation_flag: string;
  age: string;
  time: string;
  diff: string;
  category_name: string;
  category_rank: string;
  finish_rank_gender: string;
  live_tracking_activated: number;
  participant_app_id: number | null;
  customer_app_id: number | null;
  checkpoints: Checkpoint[];
  utmb_index?: string;
  finish_rank_agegroup?: string | number | null;
  password_protected: 0|1,
  checkpointActualTime?: string;
  checkpointRanking?: string;
  checkpointDiff?: string;
  wave:string
  // ✅ Teams (duo up to 5) — `name` already carries the team name; these are its
  // members. Empty for every solo entrant. `category_name` above already
  // carries the AgeGroup ("Men Team"), so it needs nothing new here.
  name_participant_1?: string;
  name_participant_2?: string;
  // Teams of up to 5 (2026-12-17); see utils/teamMembers.
  name_participant_3?: string;
  name_participant_4?: string;
  name_participant_5?: string;
}

export interface Checkpoint {
  name: string;
  race_time: string;
  actual_time: string;
  ranking: string;
  rank_gender: string;
  rank_agegroup: string;
  day_name: string;
  is_crossed: boolean;
  is_start: boolean;
  is_finish: boolean;
  diff: string;   
}

// Event-level checkpoint list item from the backend `checkpoints_list`.
// Used to build the checkpoint filter dropdown independently of results,
// so the dropdown survives when a selected checkpoint has zero crossings.
export interface CheckpointListItem {
  checkpoint_index: number;
  name: string;
  distance: string;
  is_start: boolean;
  is_finish: boolean;
}

export interface FilterOption {
  label: string;
  value: string;
}

export interface FiltersState {
  distance: FilterOption;
  type: FilterOption;
  category: FilterOption;
}

export interface Distance {
  product_option_value_app_id: number;
  distance_name: string;
  is_selected: number;
}

export interface Category {
  key: string;
  label: string;
}

export interface Pagination {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
}

export interface Statistics {
  crossed: number;
  expected: number;
  started: number;
  dnf: number;
}

export interface EventRankingParams {
  product_app_id: number;
  product_option_value_app_id?: number;
  from_live: 0 | 1;
  filter_category: string;
  page: number;
  checkpoint_index?: number | null;
}

export interface EventRankingResponse {
  distances: Distance[];
  categories: Category[];
  results: RaceResult[];
  pagination: Pagination;
  statistics: Statistics;
  checkpoints_list?: CheckpointListItem[];  
  event?: {
    race_name: string;
    distance_name: string;
    product_app_id: number;
    category_id: number;
    product_option_value_app_id: number;
    from_live: 0 | 1;
    race_status: string;
    race_progress_status?: string;  // ✅ 'not_started' | 'in_progress' | 'finished'
    show_utmb_index?: number;
    race_date?: string | null;
    product_race_date?: string | null;
  };
}

export const resultList = {
  /**
   * Get event ranking with filters
   */
  getEventRanking: async (
    params: EventRankingParams,
  ): Promise<EventRankingResponse> => {
    try {
      const headers = await API_CONFIG.getHeaders();
      const language_id = getCurrentLanguageId();
      const deviceId = await getDeviceId();

      if (API_CONFIG.DEBUG) {
        console.log("📡 Fetching event ranking:", {
          product_app_id: params.product_app_id,
          product_option_value_app_id: params.product_option_value_app_id,
          from_live: params.from_live,
          filter_category: params.filter_category,
          page: params.page,
        });
      }

      const requestBody: any = {
        product_app_id: params.product_app_id,
        from_live: params.from_live,
        filter_category: params.filter_category,
        page: params.page,
        language_id,
        device_id: deviceId,

      };
      if (params.checkpoint_index !== undefined && params.checkpoint_index !== null) {
        requestBody.checkpoint_index = params.checkpoint_index;
      }


      if (params.product_option_value_app_id !== undefined && params.product_option_value_app_id != 0) {
        requestBody.product_option_value_app_id =
          params.product_option_value_app_id;
      }
      

      const response = await apiClient.post<EventRankingResponse>(
        getApiEndpoint(API_CONFIG.ENDPOINTS.GET_EVENT_RANKING),
        requestBody,
        {
          headers,
          timeout: API_CONFIG.TIMEOUT,
        },
      );

    

      const data = response.data;

      if (API_CONFIG.DEBUG) {
        console.log("✅ Event ranking loaded:", {
          distances: data.distances?.length || 0,
          categories: data.categories?.length || 0,
          results: data.results?.length || 0,
          pagination: data.pagination,
          event: data.event,
          show_utmb_index: data.event?.show_utmb_index,
        });
      }

      if (
        !data.distances ||
        !data.categories ||
        !data.results ||
        !data.pagination
      ) {
        if (API_CONFIG.DEBUG) {
          console.error("❌ Invalid response structure:", data);
        }
        throw new Error("Invalid response structure");
      }

      return data;
    } catch (error: any) {
      if (API_CONFIG.DEBUG) {
        console.error("❌ Get event ranking error:", error);
        if (error.response?.data) {
          console.error("❌ Error response data:", error.response.data);
        }
      }

      if (error.response?.data?.error) {
        throw new Error(error.response.data.error);
      }

      throw error;
    }
  },
};