// Live whale-trade feed (HIP-57): the initial last-8 fetch from the
// whale-trades edge function plus the Supabase Realtime broadcast
// subscription for new trades. Both producers (the Python kalshi server and
// the edge function) emit the same yes-normalized payload shape, so the
// ticker and modal never re-normalize.

import { createClient } from "@supabase/supabase-js";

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

// Subscribe to the "whale-trades" Realtime broadcast channel; onTrade fires
// for every published whale trade. Returns an unsubscribe that removes the
// channel and closes the socket.
export function subscribeWhaleTrades(
  supabaseUrl: string,
  anonKey: string,
  onTrade: (trade: WhaleFeedItem) => void,
): () => void {
  const client = createClient(supabaseUrl, anonKey);
  const channel = client
    .channel("whale-trades")
    .on("broadcast", { event: "whale_trade" }, (message) => {
      onTrade(message.payload as WhaleFeedItem);
    })
    .subscribe();
  return () => {
    void client.removeChannel(channel);
    client.realtime.disconnect();
  };
}
