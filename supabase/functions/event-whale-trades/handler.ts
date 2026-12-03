// Request handler for the /event-whale-trades edge function. Lives in its
// own module (not index.ts) so index.test.ts can import it without triggering
// the top-level Deno.serve() in index.ts. See index.ts for the CORS and
// auth design notes.
//
// Serves the web app's expanded-game whale tape (HIP-81): every persisted
// whale trade for one kalshi event, oldest first, yes-normalized, in the
// chart's per-trade shape ({ id, time, side, amount, price } — the shape the
// FE previously mocked). Resolution is three indexed eq/in lookups, never a
// pattern scan: kalshi_events.event_ticker (UNIQUE) -> kalshi_markets.event_id
// (FK) -> whale_trades.kalshi_market_id (FK). Completeness: the Python
// producer never persists a row with NULL kalshi_market_id (unmatched tickers
// are skipped at insert, src/kalshi_testing/persistence.py), so the id-list
// query misses no rows. An unknown event (or one with no markets) is 200 [],
// not 404 — the FE renders an empty state, not an error. Normalization reuses
// whale-trades' normalizeWhaleTrade so the yes-side rule lives in exactly one
// place; unnormalizable rows are skipped + logged, never fatal. No
// server-side cache: the 20s TTL is an FE requirement.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { jsonBodyResponse } from "../_shared/compress.ts";
import {
  corsHeaders,
  normalizeWhaleTrade,
  type WhaleTradeRow,
} from "../whale-trades/handler.ts";
// Re-exported so index.ts can import it from THIS module (the whale-trades
// function owns the fail-closed CORS logic; both functions share it).
export { corsHeaders };

// Kalshi event tickers: series code + hyphenated game segment(s), e.g.
// KXNBAGAME-26NOV24BOSMIA. Anything else is a 400, never queried.
const EVENT_TICKER = /^[A-Z0-9]+(-[A-Z0-9]+)+$/;

// PostgREST max_rows (supabase/config.toml): the hard ceiling on any one
// response. A full page means real truncation — warned, never silent.
const ROW_CAP = 1000;

// The chart's per-trade shape (previously the FE's mocked tape): time is
// epoch ms, amount is USD notional, price is integer cents of the bought
// contract, side is which team the taker bought after yes-normalization.
export interface EventWhaleTrade {
  id: string;
  time: number;
  side: "away" | "home";
  amount: number;
  price: number;
}

// The three DB seams, one per indexed lookup. The anon key is sufficient:
// all three tables grant SELECT to anon via RLS — no service role on a
// public feed. Each throws on query error; the handler maps that to 500.
export async function queryEventId(
  supabaseUrl: string,
  anonKey: string,
  eventTicker: string,
): Promise<number | null> {
  const supabase = createClient(supabaseUrl, anonKey);
  const { data, error } = await supabase
    .from("kalshi_events")
    .select("id")
    .eq("event_ticker", eventTicker);
  if (error) throw new Error(error.message);
  return data && data.length > 0 ? (data[0].id as number) : null;
}

export async function queryMarketIds(
  supabaseUrl: string,
  anonKey: string,
  eventId: number,
): Promise<number[]> {
  const supabase = createClient(supabaseUrl, anonKey);
  const { data, error } = await supabase
    .from("kalshi_markets")
    .select("id")
    .eq("event_id", eventId);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => r.id as number);
}

export async function queryEventTrades(
  supabaseUrl: string,
  anonKey: string,
  marketIds: number[],
): Promise<WhaleTradeRow[]> {
  const supabase = createClient(supabaseUrl, anonKey);
  const { data, error } = await supabase
    .from("whale_trades")
    .select("id, market_ticker, taker_outcome_side, count_fp, price_dollars, is_block_trade, ts_ms")
    .in("kalshi_market_id", marketIds)
    .order("ts_ms", { ascending: true })
    .order("id", { ascending: true })
    .limit(ROW_CAP);
  if (error) throw new Error(error.message);
  return (data ?? []) as WhaleTradeRow[];
}

export interface EventWhaleTradesHandlerOptions {
  fetchEventId?: typeof queryEventId; // injectable DB seams for tests
  fetchMarketIds?: typeof queryMarketIds;
  fetchTrades?: typeof queryEventTrades;
}

export function createEventWhaleTradesHandler(
  options: EventWhaleTradesHandlerOptions = {},
) {
  const fetchEventId = options.fetchEventId ?? queryEventId;
  const fetchMarketIds = options.fetchMarketIds ?? queryMarketIds;
  const fetchTrades = options.fetchTrades ?? queryEventTrades;

  return async function handler(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }
    if (req.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, OPTIONS", ...corsHeaders(req) },
      });
    }

    const event = new URL(req.url).searchParams.get("event") ?? "";
    if (!EVENT_TICKER.test(event)) {
      return json(
        { error: "invalid params: event must be a kalshi event ticker" },
        400,
        req,
      );
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    if (!supabaseUrl || !anonKey) {
      // Names only, never values — makes "server misconfigured" self-diagnosing
      // from the function logs instead of a silent 500.
      const missing = [
        supabaseUrl ? null : "SUPABASE_URL",
        anonKey ? null : "SUPABASE_ANON_KEY",
      ].filter(Boolean);
      console.error(`missing required env var(s): ${missing.join(", ")}`);
      return json({ error: "server misconfigured" }, 500, req);
    }

    try {
      const eventId = await fetchEventId(supabaseUrl, anonKey, event);
      if (eventId === null) return json([], 200, req); // unknown event
      const marketIds = await fetchMarketIds(supabaseUrl, anonKey, eventId);
      if (marketIds.length === 0) return json([], 200, req);
      const rows = await fetchTrades(supabaseUrl, anonKey, marketIds);
      if (rows.length >= ROW_CAP) {
        console.warn(
          `event-whale-trades: response for ${event} hit the ${ROW_CAP}-row ` +
            "cap (PostgREST max_rows) — trades are truncated",
        );
      }

      const trades: EventWhaleTrade[] = [];
      for (const row of rows) {
        try {
          const n = normalizeWhaleTrade(row);
          trades.push({
            id: String(n.id),
            time: n.ts_ms,
            side: n.outcome === n.home ? "home" : "away",
            amount: n.notional_dollars,
            price: Math.round(n.price * 100),
          });
        } catch (err) {
          // Fail visibly: an unnormalizable row is skipped and logged, never
          // returned with a guessed outcome and never fatal to the response.
          console.error(
            `skipping whale trade id=${row?.id}: ${(err as Error).message}`,
          );
        }
      }
      return json(trades, 200, req);
    } catch (err) {
      console.error(
        `event-whale-trades query failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return json({ error: "failed to load whale trades" }, 500, req);
    }
  };
}

// Exported for the HIP-99 tests: the response-construction seam (gzip over
// 1KB via the shared helper; CORS headers untouched).
export function json(body: unknown, status: number, req: Request): Promise<Response> {
  return jsonBodyResponse(JSON.stringify(body), status, req, {
    "Content-Type": "application/json",
    ...corsHeaders(req),
  });
}

export const handler = createEventWhaleTradesHandler();
