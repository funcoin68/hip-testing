// League game counts (HIP-64): the Home Screen cards load per-league
// active/live counts through the league-counts edge function — SQL aggregate
// COUNTs over kalshi_events, counts only, never event rows. The function
// owns the counting rules (active = espn_status present and not
// STATUS_FINAL; live = not final AND (ESPN live state present OR scheduled
// start in the past)); this client only transports.

export interface LeagueCounts {
  active: number;
  live: number;
}

export type LeagueCountsResponse = Record<'NBA' | 'NFL' | 'CFB', LeagueCounts>;

// The gateway requires the anon key as Bearer (verify_jwt = true).
// CORS for this endpoint is owned by the edge function, not this client:
// supabase/functions/league-counts/handler.ts (corsHeaders) emits
// Access-Control-Allow-Origin only for origins listed in the deployed
// ME_ALLOWED_ORIGINS secret and fails closed (no ACAO) for every other
// origin; the contract is pinned by
// supabase/functions/league-counts/index.test.ts.
export async function fetchLeagueCounts(
  supabaseUrl: string,
  anonKey: string,
): Promise<LeagueCountsResponse> {
  const res = await fetch(`${supabaseUrl}/functions/v1/league-counts`, {
    headers: { Authorization: `Bearer ${anonKey}` },
  });
  if (!res.ok) {
    throw new Error(`league-counts edge function returned ${res.status}`);
  }
  return (await res.json()) as LeagueCountsResponse;
}
