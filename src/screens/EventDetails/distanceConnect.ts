/**
 * Whether a distance card offers its connect / register button. Pure - tested in
 * distanceConnect.test.ts (npm run test:distance-connect).
 *
 * The API sets registration_closed on a distance that is only a results list
 * (GT80 BC next to GT80). Its status alone cannot decide this: 'unavailable' also
 * means an event that is not configured yet, where the card keeps its button.
 * A runner already registered there keeps it too, as that is how they undo.
 *
 * A distance that has ENDED (countdown.status 'finished': past its end_time, or
 * start + 24 h without one - the same moment insert_participant_app_api answers
 * event_finished) has no button either (2026-11-30, Trail de la Soupe): on the
 * Sunday the Saturday cards still offered Connect, and 102 accounts tapped one
 * during the Sunday races and got "event has ended" - at least 3 of them Sunday
 * runners (173B, 137B, 1615) who then never connected their real distance.
 */
type ConnectItem = {
  registration_closed?: number;
  registration_status?: string;
  countdown?: { status?: string } | null;
};

export function canShowConnectButton(item: ConnectItem): boolean {
  if (item.registration_status === 'registered') return true;
  if (item.registration_closed === 1) return false;
  return item.countdown?.status !== 'finished';
}
