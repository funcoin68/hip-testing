// Live whale-trade feed (HIP-57): the initial last-8 fetch from the
// whale-trades edge function plus the Supabase Realtime broadcast
// subscription for new trades. Both entry points pass every payload through
// normalizeFeedTrade (HIP-70): an already yes-normalized payload passes
// through untouched, and a raw whale_trades row (taker_outcome_side +
// taker-side price) is normalized here — a taker "no" renders as a yes on
// the opposite outcome at 1 - price. Items that fit neither shape are
// dropped and logged, never rendered with a guessed outcome.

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

// Raw whale_trades row shape (supabase/migrations/20261127000000_whale_trades.sql),
// where price_dollars is the taker-side price — the no-price when side is
// "no". This is the one raw shape normalizeFeedTrade accepts.
export interface RawWhaleTradeRow {
  id: number;
  market_ticker: string;
  taker_outcome_side: string;
  count_fp: number;
  price_dollars: number; // the taker-side price, as pushed
  is_block_trade: boolean;
  ts_ms: number;
}

const NBA_SERIES_TICKER = "KXNBAGAME";
const NFL_SERIES_TICKER = "KXNFLGAME";

// The 32 Kalshi NFL team codes (mirrors supabase/functions/whale-trades/handler.ts).
const NFL_TEAM_CODES = new Set([
  "ARI", "ATL", "BAL", "BUF", "CAR", "CHI", "CIN", "CLE", "DAL", "DEN",
  "DET", "GB", "HOU", "IND", "JAC", "KC", "LAC", "LAR", "LV", "MIA",
  "MIN", "NE", "NO", "NYG", "NYJ", "PHI", "PIT", "SEA", "SF", "TB",
  "TEN", "WAS",
]);

const MONTHS: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

// Kalshi ticker suffix: <YYMMM><DD><AWAY><HOME>, e.g. "26NOV24BOSMIA".
const TICKER_SUFFIX = /^(\d{2})([A-Z]{3})(\d{2})([A-Z]+)$/;

function splitTeamCodes(segment: string, codes: Set<string>): [string, string] | null {
  // Split at every candidate point; exactly one split into two known codes
  // wins, zero or ambiguous splits are unparseable (never guessed).
  const splits: [string, string][] = [];
  for (let i = 2; i < segment.length - 1; i++) {
    if (codes.has(segment.slice(0, i)) && codes.has(segment.slice(i))) {
      splits.push([segment.slice(0, i), segment.slice(i)]);
    }
  }
  return splits.length === 1 ? splits[0] : null;
}

function parseTickerTeams(eventTicker: string): { away: string; home: string } {
  const suffix = eventTicker.split("-").pop() ?? "";
  const match = TICKER_SUFFIX.exec(suffix);
  if (!match) {
    throw new Error(`event ticker ${eventTicker} does not match <YYMMM><DD><AWAY><HOME>`);
  }
  const [, yy, monthRaw, dd, segment] = match;
  const month = MONTHS[monthRaw];
  if (!month) {
    throw new Error(`event ticker ${eventTicker} has unknown month ${monthRaw}`);
  }
  const year = 2000 + Number(yy);
  const day = Number(dd);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`event ticker ${eventTicker} has an invalid game date`);
  }
  const series = eventTicker.split("-", 1)[0];
  let teams: [string, string] | null;
  if (series === NBA_SERIES_TICKER) {
    teams = segment.length === 6 ? [segment.slice(0, 3), segment.slice(3)] : null;
  } else if (series === NFL_SERIES_TICKER) {
    teams = splitTeamCodes(segment, NFL_TEAM_CODES);
  } else {
    throw new Error(`event ticker ${eventTicker} has unknown series ${series}`);
  }
  if (!teams) {
    throw new Error(`event ticker ${eventTicker} does not encode away/home teams`);
  }
  return { away: teams[0], home: teams[1] };
}

// Normalize one feed payload to a WhaleFeedItem. An item that already has an
// `outcome` field is yes-normalized (edge-function fetch or current server
// push) and passes through untouched — never double-flipped. An item with a
// `taker_outcome_side` field is a raw whale_trades row: side "yes" keeps the
// ticker-suffix code and taker price; side "no" maps to the complement team
// at 1 - price. Anything else throws — the caller logs and drops the item,
// never rendering a guessed outcome.
export function normalizeFeedTrade(item: unknown): WhaleFeedItem {
  if (!item || typeof item !== "object") {
    throw new Error(`whale feed item is not an object: ${typeof item}`);
  }
  const row = item as Record<string, unknown>;
  if (typeof row.outcome === "string") {
    return row as unknown as WhaleFeedItem;
  }
  if (typeof row.taker_outcome_side !== "string") {
    throw new Error("whale feed item has neither outcome nor taker_outcome_side");
  }
  const raw = row as unknown as RawWhaleTradeRow;
  const dash = raw.market_ticker.lastIndexOf("-");
  if (dash <= 0 || dash === raw.market_ticker.length - 1) {
    throw new Error(`market ticker ${raw.market_ticker} is not <event_ticker>-<YES_CODE>`);
  }
  const eventTicker = raw.market_ticker.slice(0, dash);
  const yesCode = raw.market_ticker.slice(dash + 1);
  const { away, home } = parseTickerTeams(eventTicker);
  let complement: string;
  if (yesCode === away) complement = home;
  else if (yesCode === home) complement = away;
  else {
    throw new Error(
      `yes code ${yesCode} is neither away (${away}) nor home (${home}) ` +
        `in market ticker ${raw.market_ticker}`,
    );
  }
  if (raw.taker_outcome_side !== "yes" && raw.taker_outcome_side !== "no") {
    throw new Error(`unknown taker_outcome_side ${raw.taker_outcome_side} — cannot normalize`);
  }
  const takerPrice = Number(raw.price_dollars);
  const count = Number(raw.count_fp);
  // Round the derived dollar values to kill binary float dust (1 - 0.37 is
  // 0.6299999999999999 in doubles), matching the edge function's rounding.
  const price =
    raw.taker_outcome_side === "yes" ? takerPrice : Math.round((1 - takerPrice) * 1e6) / 1e6;
  const notional = Math.round(count * takerPrice * 100) / 100;
  return {
    id: raw.id,
    market_ticker: raw.market_ticker,
    away,
    home,
    outcome: raw.taker_outcome_side === "yes" ? yesCode : complement,
    count_fp: count,
    price,
    notional_dollars: notional,
    is_block_trade: raw.is_block_trade,
    ts_ms: raw.ts_ms,
  };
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
  const items = (await res.json()) as unknown[];
  const trades: WhaleFeedItem[] = [];
  for (const item of items) {
    try {
      trades.push(normalizeFeedTrade(item));
    } catch (err) {
      // Fail visibly: an unnormalizable item is skipped and logged, never
      // rendered with a guessed outcome and never fatal to the whole feed.
      console.error(`skipping whale feed item: ${(err as Error).message}`);
    }
  }
  return trades;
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
      try {
        onTrade(normalizeFeedTrade(message.payload));
      } catch (err) {
        // Fail visibly: drop and log an unnormalizable broadcast rather than
        // rendering a guessed outcome.
        console.error(`dropping whale trade broadcast: ${(err as Error).message}`);
      }
    })
    .subscribe();
  return () => {
    void client.removeChannel(channel);
  };
}
