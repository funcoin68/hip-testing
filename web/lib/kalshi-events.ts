// League events feed (HIP-60): the NBA/NFL/CFB league tabs load real
// kalshi_events rows through the kalshi-events edge function — never a
// direct DB query from the web app. The function applies the tab rules
// (active = espn_status != STATUS_FINAL; finished = STATUS_FINAL with a
// scheduled start inside the trailing 48h); this client only transports.

export interface KalshiEventItem {
  event_ticker: string;
  title: string;
  away_team: string;
  home_team: string;
  espn_start_ts: string; // rows with NULL start/status never leave the function
  espn_status: string;
  espn_end_ts: string | null;
  url: string | null;
  // HIP-69 live state (HIP-56 columns): null before tipoff or when ESPN
  // omits a field — the card renders no live section for nulls.
  espn_period: number | null;
  espn_time_remaining: string | null;
  espn_home_score: number | null;
  espn_away_score: number | null;
  // HIP-77: real per-game whale volume (USD notional), served rounded to at
  // most 2 decimals; an event with no whale trades serves 0.
  whale_home_volume: number;
  whale_away_volume: number;
  // HIP-92: the winning team for a finished game — always one of this row's
  // own away_team/home_team — or null when unresolved (no settled market,
  // VOID-only, or a derivation conflict server-side).
  winner: string | null;
}

export type LeagueTab = "active" | "finished";

// The gateway requires the anon key as Bearer (verify_jwt = true).
// CORS for this endpoint is owned by the edge function, not this client:
// supabase/functions/kalshi-events/handler.ts (corsHeaders) emits
// Access-Control-Allow-Origin only for origins listed in the deployed
// KALSHI_EVENTS_ALLOWED_ORIGINS secret and fails closed (no ACAO) for every
// other origin; the contract is pinned by
// supabase/functions/kalshi-events/index.test.ts.
export async function fetchLeagueEvents(
  supabaseUrl: string,
  anonKey: string,
  league: "NBA" | "NFL" | "CFB",
  tab: LeagueTab,
): Promise<KalshiEventItem[]> {
  const res = await fetch(
    `${supabaseUrl}/functions/v1/kalshi-events?league=${league}&tab=${tab}`,
    { headers: { Authorization: `Bearer ${anonKey}` } },
  );
  if (!res.ok) {
    throw new Error(`kalshi-events edge function returned ${res.status}`);
  }
  return (await res.json()) as KalshiEventItem[];
}

// HIP-66: 30s in-memory cache keyed by the full input (league + status tab),
// so switching back to a recently fetched tab renders instantly with zero
// network requests and no background refresh. Only successful responses are
// stored; failures are never cached, so the next switch retries.
const TTL_MS = 30_000;
const cache = new Map<string, { rows: KalshiEventItem[]; fetchedAt: number }>();

// Synchronous lookup so a cache hit can render without ever flipping
// `loading` (no spinner). Returns null — and evicts — once the entry is
// older than the TTL.
export function getCachedLeagueEvents(
  league: "NBA" | "NFL" | "CFB",
  tab: LeagueTab,
): KalshiEventItem[] | null {
  const key = `${league}:${tab}`;
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt >= TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.rows;
}

export async function fetchLeagueEventsCached(
  supabaseUrl: string,
  anonKey: string,
  league: "NBA" | "NFL" | "CFB",
  tab: LeagueTab,
): Promise<KalshiEventItem[]> {
  const rows = await fetchLeagueEvents(supabaseUrl, anonKey, league, tab);
  cache.set(`${league}:${tab}`, { rows, fetchedAt: Date.now() });
  return rows;
}
