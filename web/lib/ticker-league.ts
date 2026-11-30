// League label for a Kalshi market ticker (HIP-65): pure-frontend mapping off
// the ticker string, so the ticker row and whale-alert dialog can prepend
// `NBA: ` / `NFL: ` without any payload or backend changes. Prefix match (not
// exact series) so sibling series like totals/spreads classify too.

export function leagueFromTicker(ticker: string): 'NBA' | 'NFL' | null {
  if (ticker.startsWith('KXNBA')) return 'NBA';
  if (ticker.startsWith('KXNFL')) return 'NFL';
  console.warn('unrecognized market ticker, no league prefix:', ticker);
  return null;
}
