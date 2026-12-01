// League label for a Kalshi market ticker (HIP-65): pure-frontend mapping off
// the ticker string, so the ticker row and whale-alert dialog can prepend
// `NBA: ` / `NFL: ` without any payload or backend changes. Prefix match (not
// exact series) so sibling series like totals/spreads classify too.

// Warn once per ticker: leagueFromTicker runs in the per-item render path
// and the marquee duplicates the track, so warning on every call would storm
// the console for a single unrecognized ticker.
const warnedTickers = new Set<string>();

export function leagueFromTicker(ticker: string): 'NBA' | 'NFL' | 'CFB' | null {
  if (ticker.startsWith('KXNBA')) return 'NBA';
  if (ticker.startsWith('KXNFL')) return 'NFL';
  if (ticker.startsWith('KXNCAAF')) return 'CFB';
  if (!warnedTickers.has(ticker)) {
    warnedTickers.add(ticker);
    console.warn('unrecognized market ticker, no league prefix:', ticker);
  }
  return null;
}
