// HIP-92: result-state derivation for game cards, extracted like
// espn-status.ts so the rule is testable without rendering. The
// kalshi-events edge function already resolved winning_side to a team code
// (winner: one of away_team/home_team, or null); the FE only branches on
// final + winner presence: 'win' renders the checkmark, 'pending' the
// RESULT PENDING chip, 'none' nothing — live and upcoming games stay
// visually unchanged.

import type { GameStatus } from './espn-status.ts';

export type GameResult = 'win' | 'pending' | 'none';

export function gameResult(status: GameStatus, winner: string | null): GameResult {
  if (status !== 'final') return 'none';
  return winner !== null ? 'win' : 'pending';
}
