// Per-event whale trades feed (HIP-81): the expanded game's whale tape loads
// real rows through the event-whale-trades edge function — never a direct DB
// query from the web app. The function owns resolution (event ticker ->
// markets -> trades) and yes-normalization; this client only transports.
//
// 20s in-memory TTL cache keyed by event ticker: collapsing and re-expanding
// within the window renders the cached tape with zero network requests.
// Unlike the kalshi-events cache (lib/kalshi-events.ts), stale entries are
// NOT evicted — only successful responses refresh `fetchedAt`, so expired
// data stays available (the page keeps rendering it while a refetch is in
// flight) and failures never poison the cache. Concurrent callers for the
// same ticker share one in-flight promise, so one expand is exactly one
// network request.

export interface EventWhaleTrade {
  id: string;
  time: number; // epoch ms
  side: 'away' | 'home'; // which team the taker bought, after yes-normalization
  amount: number; // USD notional
  price: number; // cents 1..99 of the bought contract
}

// The gateway requires the anon key as Bearer (verify_jwt = true).
// CORS for this endpoint is owned by the edge function, not this client:
// supabase/functions/event-whale-trades/handler.ts reuses whale-trades'
// corsHeaders, which emits Access-Control-Allow-Origin only for origins
// listed in the deployed WHALE_TRADES_ALLOWED_ORIGINS secret and fails
// closed (no ACAO) for every other origin; the contract is pinned by
// supabase/functions/event-whale-trades/index.test.ts.
export async function fetchEventWhaleTrades(
  supabaseUrl: string,
  anonKey: string,
  eventTicker: string,
): Promise<EventWhaleTrade[]> {
  const res = await fetch(
    `${supabaseUrl}/functions/v1/event-whale-trades?event=${encodeURIComponent(eventTicker)}`,
    { headers: { Authorization: `Bearer ${anonKey}` } },
  );
  if (!res.ok) {
    throw new Error(`event-whale-trades edge function returned ${res.status}`);
  }
  return (await res.json()) as EventWhaleTrade[];
}

const TTL_MS = 20_000;
const cache = new Map<string, { trades: EventWhaleTrade[]; fetchedAt: number }>();
const inFlight = new Map<string, Promise<EventWhaleTrade[]>>();

// Synchronous fresh-entry lookup: a hit (< 20s since the last successful
// fetch) renders without any network request. Stale entries are kept (not
// evicted) but reported as a miss here so the caller revalidates.
export function getCachedEventWhaleTrades(eventTicker: string): EventWhaleTrade[] | null {
  const entry = cache.get(eventTicker);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt >= TTL_MS) return null;
  return entry.trades;
}

export async function fetchEventWhaleTradesCached(
  supabaseUrl: string,
  anonKey: string,
  eventTicker: string,
): Promise<EventWhaleTrade[]> {
  const fresh = getCachedEventWhaleTrades(eventTicker);
  if (fresh) return fresh;
  const pending = inFlight.get(eventTicker);
  if (pending) return pending;
  const request = fetchEventWhaleTrades(supabaseUrl, anonKey, eventTicker)
    .then((trades) => {
      // Only successful responses refresh fetchedAt.
      cache.set(eventTicker, { trades, fetchedAt: Date.now() });
      return trades;
    })
    .finally(() => {
      inFlight.delete(eventTicker);
    });
  inFlight.set(eventTicker, request);
  return request;
}
