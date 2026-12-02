// HIP-90: ESPN status → game status mapping, extracted from rowToGame so the
// per-status behavior is testable without rendering. Default-live: any status
// not in the pre-game set and not STATUS_FINAL is mid-game (halftime,
// end-of-period, overtime, suspended, and future ESPN variants), so a new
// ESPN status can never again collapse into 'scheduled' and hide the live
// badge/scores. Pre-game/no-contest statuses are explicitly 'scheduled' —
// a LIVE badge on a postponed game would be the worse error.

export type GameStatus = 'scheduled' | 'live' | 'final';

const PRE_GAME_STATUSES = new Set([
  'STATUS_SCHEDULED',
  'STATUS_POSTPONED',
  'STATUS_CANCELED',
  'STATUS_DELAYED',
]);

export function mapEspnStatus(espnStatus: string): GameStatus {
  if (espnStatus === 'STATUS_FINAL') return 'final';
  if (PRE_GAME_STATUSES.has(espnStatus)) return 'scheduled';
  return 'live';
}
