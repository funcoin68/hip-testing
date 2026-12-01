// Live whale-trade feed (HIP-57): the initial last-8 fetch from the
// whale-trades edge function plus the Supabase Realtime broadcast
// subscription for new trades. Both producers (the Python kalshi server and
// the edge function) emit the same yes-normalized payload shape, so the
// ticker and modal never re-normalize.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export interface WhaleFeedItem {
  id: number;
  market_ticker: string;
  away: string;
  home: string;
  outcome: string; // yes-normalized: the contract the taker actually bought
  count_fp: number;
  price: number; // yes-normalized price of the bought contract (dollars 0..1)
  notional_dollars: number; // count_fp x taker-side price (money that moved)
  is_block_trade: boolean;
  ts_ms: number;
}

// The 8 most recent persisted whale trades, newest first, yes-normalized.
// The gateway requires the anon key as Bearer (verify_jwt = true).
// CORS for this endpoint is owned by the edge function, not this client:
// supabase/functions/whale-trades/handler.ts (corsHeaders) emits
// Access-Control-Allow-Origin only for origins listed in the deployed
// WHALE_TRADES_ALLOWED_ORIGINS secret and fails closed (no ACAO) for every
// other origin; the contract is pinned by
// supabase/functions/whale-trades/index.test.ts.
export async function fetchRecentWhaleTrades(
  supabaseUrl: string,
  anonKey: string,
): Promise<WhaleFeedItem[]> {
  const res = await fetch(`${supabaseUrl}/functions/v1/whale-trades`, {
    headers: { Authorization: `Bearer ${anonKey}` },
  });
  if (!res.ok) {
    throw new Error(`whale-trades edge function returned ${res.status}`);
  }
  return (await res.json()) as WhaleFeedItem[];
}

// One module-scoped client for the app's lifetime (HIP-58): the old code
// built a fresh client per visibility toggle and called
// realtime.disconnect() in the unsubscribe, which closes the underlying
// WebSocket immediately — and closing a CONNECTING socket is exactly what
// makes the browser log "WebSocket is closed before the connection is
// established" (e.g. a quick hidden -> visible toggle while the handshake
// is in flight). supabase-js owns the socket lifecycle; we only ever add
// and remove channels on this shared client.
let sharedClient: SupabaseClient | null = null;
let sharedUrl: string | null = null;
let sharedAnonKey: string | null = null;

function feedClient(supabaseUrl: string, anonKey: string): SupabaseClient {
  if (!sharedClient) {
    sharedClient = createClient(supabaseUrl, anonKey);
    sharedUrl = supabaseUrl;
    sharedAnonKey = anonKey;
  } else if (supabaseUrl !== sharedUrl || anonKey !== sharedAnonKey) {
    // Fail visibly: the shared client is bound to the first credentials it
    // saw, so silently reusing it for a different project would be a bug.
    throw new Error(
      "whale-feed: supabaseUrl/anonKey changed after the shared client was created",
    );
  }
  return sharedClient;
}

// Subscribe to the "whale-trades" Realtime broadcast channel; onTrade fires
// for every published whale trade. Returns an unsubscribe that removes the
// channel; the shared socket stays open (supabase-js manages it), so no
// scroller updates or modals happen in the background but nothing ever
// closes a mid-handshake WebSocket.
export function subscribeWhaleTrades(
  supabaseUrl: string,
  anonKey: string,
  onTrade: (trade: WhaleFeedItem) => void,
): () => void {
  const client = feedClient(supabaseUrl, anonKey);
  const channel = client
    .channel("whale-trades")
    .on("broadcast", { event: "whale_trade" }, (message) => {
      // TEMP (HIP-71): raw wire payload dump — grep "[WS-RAW]" to remove.
      console.log("[WS-RAW] whale_trade", message.payload);
      onTrade(message.payload as WhaleFeedItem);
    })
    .subscribe();
  return () => {
    void client.removeChannel(channel);
  };
}
