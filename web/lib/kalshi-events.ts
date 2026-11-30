// League events feed (HIP-60): the NBA/NFL league tabs load real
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
  league: "NBA" | "NFL",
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
