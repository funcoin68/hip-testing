// Earnings events feed (HIP-106): the Earnings tab loads league='EARNINGS'
// kalshi_events rows through the earnings-events edge function — never a
// direct DB query from the web app. The function owns ordering (event_date
// ascending), the NULL-event_date exclusion, and the per-market whale
// volume; this client only transports.

export interface EarningsTrade {
  id: string;
  time: number; // epoch ms
  side: "yes" | "no"; // RAW taker side — no away/home normalization exists for earnings
  amount: number; // USD notional, 2dp
  price: number; // cents 1..99 of the bought contract
}

export interface EarningsMarket {
  market_ticker: string;
  title: string;
  whale_volume: number; // USD notional, 2dp; 0 for a market with no whale trades
  trades: EarningsTrade[];
}

export interface EarningsEventItem {
  event_ticker: string;
  title: string;
  company_ticker: string | null;
  event_date: string; // "YYYY-MM-DD" — rows with NULL event_date never leave the function
  url: string | null;
  markets: EarningsMarket[];
}

// The gateway requires the anon key as Bearer (verify_jwt = true).
// CORS for this endpoint is owned by the edge function, not this client:
// supabase/functions/earnings-events/handler.ts (corsHeaders) emits
// Access-Control-Allow-Origin only for origins listed in the deployed
// EARNINGS_EVENTS_ALLOWED_ORIGINS secret and fails closed (no ACAO) for
// every other origin; the contract is pinned by
// supabase/functions/earnings-events/index.test.ts.
export async function fetchEarningsEvents(
  supabaseUrl: string,
  anonKey: string,
): Promise<EarningsEventItem[]> {
  const res = await fetch(`${supabaseUrl}/functions/v1/earnings-events`, {
    headers: { Authorization: `Bearer ${anonKey}` },
  });
  if (!res.ok) {
    throw new Error(`earnings-events edge function returned ${res.status}`);
  }
  return (await res.json()) as EarningsEventItem[];
}

// 30s in-memory cache (HIP-66 pattern): switching back to the Earnings tab
// inside the window renders instantly with zero network requests. Only
// successful responses are stored; failures are never cached, so the next
// visit retries.
const TTL_MS = 30_000;
let cache: { rows: EarningsEventItem[]; fetchedAt: number } | null = null;

// Synchronous lookup so a cache hit can render without ever flipping
// `loading` (no spinner). Returns null — and evicts — once the entry is
// older than the TTL.
export function getCachedEarningsEvents(): EarningsEventItem[] | null {
  if (!cache) return null;
  if (Date.now() - cache.fetchedAt >= TTL_MS) {
    cache = null;
    return null;
  }
  return cache.rows;
}

export async function fetchEarningsEventsCached(
  supabaseUrl: string,
  anonKey: string,
): Promise<EarningsEventItem[]> {
  const rows = await fetchEarningsEvents(supabaseUrl, anonKey);
  cache = { rows, fetchedAt: Date.now() };
  return rows;
}
