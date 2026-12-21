import { TFunction } from 'i18next';

/**
 * Format date to "15-January-2026" format with translated month names
 * @param dateString - Date string from API (e.g., "2026-01-15" or "15/01/2026")
 * @param t - Translation function
 * @returns Formatted date string (e.g., "15-January-2026")
 */
const ENGLISH_MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

export const formatEventDate = (dateString: string, t: TFunction): string => {
  try {
    // Parse the date string
    let date: Date;
    
    // ✅ 2026-12-19: numeric dates are built from their parts in LOCAL time. new Date("2026-12-27")
    // is UTC midnight, and getDate() below is local: a phone west of UTC (the Americas; the EAS
    // iOS simulator) showed event 28 as "26 December 2026". A race date is a calendar day, never
    // an instant. Impossible parts ("2026-13-45") still come back unchanged, as before.
    const numeric = dateString.trim().match(/^(\d{1,4})[-/](\d{1,2})[-/](\d{1,4})/);
    if (numeric) {
      // "2026-01-15" / "2026/01/15" (year first) or "15-01-2026" / "15/01/2026" (day first)
      const yearFirst = numeric[1].length === 4;
      const y = Number(yearFirst ? numeric[1] : numeric[3]);
      const mo = Number(numeric[2]);
      const d = Number(yearFirst ? numeric[3] : numeric[1]);
      date = new Date(y, mo - 1, d);
      if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) {
        return dateString;   // not a real day (month 13, 31 February, ...)
      }
    } else {
      // "25 September 2026" — the API's English 'd F Y' (race_date_formatted).
      // Read by hand: Hermes does not reliably parse month names, and the
      // client asked for the month in the app's language (2026-10-23).
      const m = dateString.trim().match(/^(\d{1,2}) ([A-Za-z]+) (\d{4})$/);
      const named = m ? ENGLISH_MONTHS.indexOf(m[2].toLowerCase()) : -1;
      date = named >= 0
        ? new Date(Number(m![3]), named, Number(m![1]))
        : new Date(dateString);   // Try to parse as is
    }
    
    // Check if date is valid
    if (isNaN(date.getTime())) {
      return dateString; // Return original if parsing fails
    }
    
    const day = date.getDate();
    const monthIndex = date.getMonth(); // 0-11
    const year = date.getFullYear();
    
    // Month names array for translation keys
    const monthKeys = [
      'january', 'february', 'march', 'april', 'may', 'june',
      'july', 'august', 'september', 'october', 'november', 'december'
    ];
    
    const monthName = t(`common:months.${monthKeys[monthIndex]}`);
    
    // Format: "15-January-2026"
    return `${day} ${monthName} ${year}`;
  } catch (error) {
    console.error('Error formatting date:', error);
    return dateString; // Return original if error
  }
};

// ✅ 2026-12-21: both bottom bars ("Participants" before the race, "Results" from race day). One copy;
// "YYYY-MM-DD" is read as a local calendar day, not UTC midnight: west of UTC the tab said
// "Results" from the eve of the race. Unknown or unparseable date = false, as before.
export const isRaceInPast = (race_date?: string | null): boolean => {
  if (!race_date) return false;
  const m = race_date.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  const parsed = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(race_date);
  if (isNaN(parsed.getTime())) return false;
  if (m && (parsed.getMonth() !== Number(m[2]) - 1 || parsed.getDate() !== Number(m[3]))) return false; // "0000-00-00", month 13

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  parsed.setHours(0, 0, 0, 0);
  return parsed <= today;
};
