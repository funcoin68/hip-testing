// Request handler for the /earnings-events edge function. Lives in its own
// module (not index.ts) so index.test.ts can import it without triggering
// the top-level Deno.serve() in index.ts. See index.ts for the CORS and
// auth design notes.
//
// Serves the web app's Earnings tab (HIP-106): every kalshi_events row with
// league='EARNINGS', ordered by event_date ascending, each with its markets
// and each market's OWN whale trades/volume. There is deliberately no
// event-level whale volume for earnings — the away/home yes-normalization
// the sports tabs use does not apply to earnings markets, so trades carry
// the RAW taker side (yes/no) and per-market volumes are computed here from
// whale_trades (Σ count_fp × price_dollars, rounded 2dp — the HIP-77 money
// rule). Rows with a NULL event_date (a ticker the scanner could not parse)
// are excluded with a visible count, never silently dropped.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { jsonBodyResponse } from "../_shared/compress.ts";

const EARNINGS_LEAGUE = "EARNINGS";

// PostgREST max_rows (supabase/config.toml): the hard ceiling on any one
// response, so every query pages with .range() until a short page. A run
// that hits the page ceiling is warned, never silent (Rule 12).
const PAGE_SIZE = 1000;
const MAX_PAGES = 10;
// In-list ids per request: keeps the query string comfortably inside URL
// length limits however many events/markets accumulate.
const ID_CHUNK = 200;

export interface EarningsEventRow {
  id: number; // kalshi_events PK — used only for the markets join, never serialized
  event_ticker: string;
  title: string;
  url: string | null;
  event_date: string | null; // date column -> "YYYY-MM-DD"
  company_ticker: string | null;
}

export interface EarningsMarketRow {
  id: number; // kalshi_markets PK — used only for the trades join, never serialized
  event_id: number;
  market_ticker: string;
  title: string;
}

export interface EarningsTradeRow {
  id: number;
  kalshi_market_id: number;
  taker_outcome_side: string;
  count_fp: number;
  price_dollars: number;
  ts_ms: number;
}

// The Earnings tab's per-trade shape: time is epoch ms, amount is USD
// notional (2dp), price is integer cents, side is the RAW taker side — no
// away/home normalization exists for earnings markets.
export interface EarningsTrade {
  id: string;
  time: number;
  side: "yes" | "no";
  amount: number;
  price: number;
}

export interface EarningsMarket {
  market_ticker: string;
  title: string;
  whale_volume: number; // Σ trade notional, 2dp; 0 for a market with no whale trades
  trades: EarningsTrade[];
}

export interface PublicEarningsEvent {
  event_ticker: string;
  title: string;
  company_ticker: string | null;
  event_date: string;
  url: string | null;
  markets: EarningsMarket[];
}

// Whale volumes are served rounded to 2 decimals for display. This is NOT
// equivalent to Postgres round(numeric, 2) on the stored aggregates: it
// operates on binary floats, so exact-half inputs (e.g. 1.005) can round
// differently than the HIP-77 migrations' numeric rounding — display-only,
// so acceptable.
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface ShapedEarnings {
  events: PublicEarningsEvent[];
  skippedNoDate: number; // rows excluded for a NULL event_date — the caller logs the count
}

// The pure shaping seam (the same testability trick as kalshi-events'
// filterEvents): grouping, per-market volume, and trade mapping live here,
// pinned by the Deno tests without a DB.
export function toPublicEvents(
  events: EarningsEventRow[],
  markets: EarningsMarketRow[],
  trades: EarningsTradeRow[],
): ShapedEarnings {
  const tradesByMarket = new Map<number, EarningsTradeRow[]>();
  for (const t of trades) {
    const list = tradesByMarket.get(t.kalshi_market_id) ?? [];
    list.push(t);
    tradesByMarket.set(t.kalshi_market_id, list);
  }
  const marketsByEvent = new Map<number, EarningsMarket[]>();
  for (const m of markets) {
    const rows = tradesByMarket.get(m.id) ?? [];
    const shaped: EarningsTrade[] = [];
    let volume = 0;
    for (const t of rows) {
      if (t.taker_outcome_side !== "yes" && t.taker_outcome_side !== "no") {
        // Fail visibly: an unknown side is skipped and logged, never
        // returned with a guessed side and never fatal to the response.
        console.error(
          `skipping earnings whale trade id=${t.id}: unknown taker_outcome_side ` +
            JSON.stringify(t.taker_outcome_side),
        );
        continue;
      }
      const amount = t.count_fp * t.price_dollars;
      volume += amount;
      shaped.push({
        id: String(t.id),
        time: t.ts_ms,
        side: t.taker_outcome_side,
        amount: round2(amount),
        price: Math.round(t.price_dollars * 100),
      });
    }
    const list = marketsByEvent.get(m.event_id) ?? [];
    list.push({
      market_ticker: m.market_ticker,
      title: m.title,
      whale_volume: round2(volume),
      trades: shaped,
    });
    marketsByEvent.set(m.event_id, list);
  }
  const out: PublicEarningsEvent[] = [];
  let skippedNoDate = 0;
  for (const e of events) {
    if (e.event_date === null) {
      skippedNoDate++;
      continue;
    }
    out.push({
      event_ticker: e.event_ticker,
      title: e.title,
      company_ticker: e.company_ticker,
      event_date: e.event_date,
      url: e.url,
      markets: marketsByEvent.get(e.id) ?? [],
    });
  }
  // event_date ascending (ISO strings sort chronologically), ticker as the
  // deterministic tiebreak.
  out.sort((a, b) =>
    a.event_date === b.event_date
      ? a.event_ticker.localeCompare(b.event_ticker)
      : a.event_date < b.event_date
        ? -1
        : 1
  );
  return { events: out, skippedNoDate };
}

// Page one PostgREST query until a short page. Hitting the page ceiling
// means real truncation — warned, never silent.
async function fetchAllPages<T>(
  build: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  label: string,
): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await build(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return rows;
  }
  console.error(
    `earnings-events: ${label} hit the ${MAX_PAGES * PAGE_SIZE}-row ceiling — results are truncated`,
  );
  return rows;
}

// The three DB seams, injectable for tests. The anon key is sufficient: all
// three tables grant SELECT to anon via RLS — no service role on a public
// feed. Each throws on query error; the handler maps that to 500.
export async function queryEvents(
  supabaseUrl: string,
  anonKey: string,
): Promise<EarningsEventRow[]> {
  const supabase = createClient(supabaseUrl, anonKey);
  return await fetchAllPages<EarningsEventRow>(
    (from, to) =>
      supabase
        .from("kalshi_events")
        .select("id, event_ticker, title, url, event_date, company_ticker")
        .eq("league", EARNINGS_LEAGUE)
        .order("event_date", { ascending: true, nullsFirst: false })
        .order("id", { ascending: true })
        .range(from, to),
    "kalshi_events",
  );
}

export async function queryMarkets(
  supabaseUrl: string,
  anonKey: string,
  eventIds: number[],
): Promise<EarningsMarketRow[]> {
  const supabase = createClient(supabaseUrl, anonKey);
  const rows: EarningsMarketRow[] = [];
  for (let i = 0; i < eventIds.length; i += ID_CHUNK) {
    const chunk = eventIds.slice(i, i + ID_CHUNK);
    rows.push(
      ...await fetchAllPages<EarningsMarketRow>(
        (from, to) =>
          supabase
            .from("kalshi_markets")
            .select("id, event_id, market_ticker, title")
            .in("event_id", chunk)
            .order("id", { ascending: true })
            .range(from, to),
        "kalshi_markets",
      ),
    );
  }
  return rows;
}

export async function queryTrades(
  supabaseUrl: string,
  anonKey: string,
  marketIds: number[],
): Promise<EarningsTradeRow[]> {
  const supabase = createClient(supabaseUrl, anonKey);
  const rows: EarningsTradeRow[] = [];
  for (let i = 0; i < marketIds.length; i += ID_CHUNK) {
    const chunk = marketIds.slice(i, i + ID_CHUNK);
    rows.push(
      ...await fetchAllPages<EarningsTradeRow>(
        (from, to) =>
          supabase
            .from("whale_trades")
            .select("id, kalshi_market_id, taker_outcome_side, count_fp, price_dollars, ts_ms")
            .in("kalshi_market_id", chunk)
            .order("ts_ms", { ascending: true })
            .order("id", { ascending: true })
            .range(from, to),
        "whale_trades",
      ),
    );
  }
  return rows;
}

export function corsHeaders(req: Request): Record<string, string> {
  const allowed = (Deno.env.get("EARNINGS_EVENTS_ALLOWED_ORIGINS") ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const origin = req.headers.get("origin") ?? "";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, content-type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
  };
  // Fail closed: only an explicitly allowlisted origin gets an ACAO header;
  // an empty allowlist means no cross-origin browser access at all.
  if (allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return headers;
}

// The response-construction seam (gzip over 1KB via the shared helper; CORS
// headers untouched) — the same shape as kalshi-events' json().
export function json(body: unknown, status: number, req: Request): Promise<Response> {
  return jsonBodyResponse(JSON.stringify(body), status, req, {
    "Content-Type": "application/json",
    ...corsHeaders(req),
  });
}

export interface EarningsEventsHandlerOptions {
  fetchEvents?: typeof queryEvents; // injectable DB seams for tests
  fetchMarkets?: typeof queryMarkets;
  fetchTrades?: typeof queryTrades;
}

export function createEarningsEventsHandler(
  options: EarningsEventsHandlerOptions = {},
) {
  const fetchEvents = options.fetchEvents ?? queryEvents;
  const fetchMarkets = options.fetchMarkets ?? queryMarkets;
  const fetchTrades = options.fetchTrades ?? queryTrades;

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
      const events = await fetchEvents(supabaseUrl, anonKey);
      if (events.length === 0) return json([], 200, req);
      const markets = await fetchMarkets(supabaseUrl, anonKey, events.map((e) => e.id));
      const trades = markets.length === 0
        ? []
        : await fetchTrades(supabaseUrl, anonKey, markets.map((m) => m.id));
      const { events: shaped, skippedNoDate } = toPublicEvents(events, markets, trades);
      if (skippedNoDate > 0) {
        console.error(
          `earnings-events: excluded ${skippedNoDate} event(s) with NULL event_date ` +
            "(ticker did not parse at ingestion)",
        );
      }
      return json(shaped, 200, req);
    } catch (err) {
      console.error(
        `earnings-events query failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return json({ error: "failed to load earnings events" }, 500, req);
    }
  };
}

export const handler = createEarningsEventsHandler();
