/**
 * Team members of a Race Result team entry - one place for every card that shows them.
 *
 * ✅ 2026-12-17 (Bastogne-Wiltz-Bastogne 70km relay): teams were built for duos
 * (Kayak Trail duo, 2026-09), so every card joined name_participant_1 & _2 only and
 * a 5-member team showed 2 names. The API now answers name_participant_1.._5
 * (api/TeamMembers.php), compacted, with "/" placeholders already dropped. The same
 * clean-up is repeated here so an older API answer ("A", "/") never shows "A & /".
 *
 * A solo entrant has all five empty -> teamMembersLine() is '' -> the card renders
 * nothing for it, exactly as before. There is no is_duo/is_team flag, by design.
 */
export const MAX_TEAM_MEMBERS = 5;

export interface TeamMemberFields {
  name_participant_1?: string | null;
  name_participant_2?: string | null;
  name_participant_3?: string | null;
  name_participant_4?: string | null;
  name_participant_5?: string | null;
}

// Only spaces and punctuation/symbols: what organisers type for a member not known yet
// ("/", "-", "…"). Same rule as the API (api/TeamMembers.php: no letter or digit -> not a
// name) for the ranges organisers can type: ASCII punctuation, Latin-1 punctuation
// (U+00A0-U+00BF) and General Punctuation (U+2000-U+206F: … – — ‘ ’ “ ”). Letters of any
// script and the digits 0-9 are kept (a value made only of Latin-1 signs such as "²" or
// "½" is dropped, where the API would keep it - no real name is one). BMP escapes only,
// no `u` flag: safe on every Hermes build.
const PLACEHOLDER = /^[\s!-\/:-@[-`{-~\u00A0-\u00BF\u2000-\u206F]*$/;

/** The real members, in order: trimmed, blanks and placeholders dropped. */
export function teamMembers(item?: TeamMemberFields | null): string[] {
  if (!item) return [];
  const values = [
    item.name_participant_1,
    item.name_participant_2,
    item.name_participant_3,
    item.name_participant_4,
    item.name_participant_5,
  ];
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== 'string') continue;
    const name = v.trim();
    if (name === '' || PLACEHOLDER.test(name)) continue;
    out.push(name);
  }
  return out;
}

/**
 * One display line: '' (solo) | "A" | "A & B" (duo, unchanged) | "A, B, C & D".
 */
export function teamMembersLine(item?: TeamMemberFields | null): string {
  const names = teamMembers(item);
  if (names.length <= 2) return names.join(' & ');
  return `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
}

/** For memo comparators: same members on both sides. */
export function sameTeamMembers(a?: TeamMemberFields | null, b?: TeamMemberFields | null): boolean {
  return teamMembersLine(a) === teamMembersLine(b);
}
