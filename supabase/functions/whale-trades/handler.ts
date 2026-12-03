// Request handler for the /whale-trades edge function. Lives in its own
// module (not index.ts) so index.test.ts can import it without triggering
// the top-level Deno.serve() in index.ts. See index.ts for the CORS and
// auth design notes.
//
// Normalization is a TypeScript port of the shared Python rule
// (src/kalshi_testing/persistence.py::normalize_whale_trade, built on
// nba_scanner._parse_ticker_suffix): a market ticker is
// <event_ticker>-<YES_CODE>; the event ticker encodes
// <YYMMM><DD><AWAY><HOME> (fixed 3+3 split for NBA, unique split into two
// known codes for the variable-length NFL/CFB codes). side=yes passes the YES code
// through; side=no maps to the complement team; both keep the raw stored
// price (HIP-72: the side flips, the price never does). Anything
// unparseable raises — the outcome is never guessed —
// and the caller skips that row with a console.error (fail visibly).

import { createClient } from "jsr:@supabase/supabase-js@2";
import { jsonBodyResponse } from "../_shared/compress.ts";

const NBA_SERIES_TICKER = "KXNBAGAME";
const NFL_SERIES_TICKER = "KXNFLGAME";
const NCAAF_SERIES_TICKER = "KXNCAAFGAME";

// The 32 Kalshi NFL team codes (mirrors nba_scanner._NFL_TEAM_CODES).
const NFL_TEAM_CODES = new Set([
  "ARI", "ATL", "BAL", "BUF", "CAR", "CHI", "CIN", "CLE", "DAL", "DEN",
  "DET", "GB", "HOU", "IND", "JAC", "KC", "LAC", "LAR", "LV", "MIA",
  "MIN", "NE", "NO", "NYG", "NYJ", "PHI", "PIT", "SEA", "SF", "TB",
  "TEN", "WAS",
]);

// The 40 Kalshi CFB team codes (mirrors nba_scanner._NCAAF_TEAM_CODES,
// verified 2026-12-01 against the open KXNCAAFGAME event tickers).
const NCAAF_TEAM_CODES = new Set([
  "AAMU", "ARMY", "BSU", "BUFF", "GASO", "HARV", "IND", "JVST", "LAM",
  "LEH", "LIB", "LT", "MER", "MIA", "MONT", "MTST", "NAU", "NAVY", "NDSU",
  "PEAY", "PV", "SDAK", "SDST", "SDSU", "SFA", "TARL", "TEX", "TNTC",
  "TOL", "TTU", "UCLA", "UGA", "UND", "UNM", "UNT", "UTAH", "UTSA",
  "WAKE", "WEB", "YSU",
]);

const MONTHS: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

// Kalshi ticker suffix: <YYMMM><DD><AWAY><HOME>, e.g. "26NOV24BOSMIA".
const TICKER_SUFFIX = /^(\d{2})([A-Z]{3})(\d{2})([A-Z]+)$/;

export interface WhaleTradeRow {
  id: number;
  market_ticker: string;
  taker_outcome_side: string;
  count_fp: number;
  price_dollars: number; // the taker-side price, as stored
  is_block_trade: boolean;
  ts_ms: number;
}

export interface NormalizedWhaleTrade {
  id: number;
  market_ticker: string;
  away: string;
  home: string;
  outcome: string; // yes-normalized: the contract the taker actually bought
  count_fp: number;
  price: number; // raw taker-side price of the bought contract (never complemented)
  notional_dollars: number; // count_fp x taker-side price (money that moved)
  is_block_trade: boolean;
  ts_ms: number;
}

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
  } else if (series === NCAAF_SERIES_TICKER) {
    teams = splitTeamCodes(segment, NCAAF_TEAM_CODES);
  } else {
    throw new Error(`event ticker ${eventTicker} has unknown series ${series}`);
  }
  if (!teams) {
    throw new Error(`event ticker ${eventTicker} does not encode away/home teams`);
  }
  return { away: teams[0], home: teams[1] };
}

export function normalizeWhaleTrade(row: WhaleTradeRow): NormalizedWhaleTrade {
  const dash = row.market_ticker.lastIndexOf("-");
  if (dash <= 0 || dash === row.market_ticker.length - 1) {
    throw new Error(`market ticker ${row.market_ticker} is not <event_ticker>-<YES_CODE>`);
  }
  const eventTicker = row.market_ticker.slice(0, dash);
  const yesCode = row.market_ticker.slice(dash + 1);
  const { away, home } = parseTickerTeams(eventTicker);
  let complement: string;
  if (yesCode === away) complement = home;
  else if (yesCode === home) complement = away;
  else {
    throw new Error(
      `yes code ${yesCode} is neither away (${away}) nor home (${home}) ` +
        `in market ticker ${row.market_ticker}`,
    );
  }
  const side = row.taker_outcome_side;
  if (side !== "yes" && side !== "no") {
    throw new Error(`unknown taker_outcome_side ${side} — cannot normalize`);
  }
  const takerPrice = Number(row.price_dollars);
  const count = Number(row.count_fp);
  // Round the derived notional to kill binary float dust; the Python
  // producer's Decimal math is exact, and both producers must emit
  // identical JSON. The price itself passes through raw (HIP-72).
  const notional = Math.round(count * takerPrice * 100) / 100;
  return {
    id: row.id,
    market_ticker: row.market_ticker,
    away,
    home,
    outcome: side === "yes" ? yesCode : complement,
    count_fp: count,
    price: takerPrice,
    notional_dollars: notional,
    is_block_trade: row.is_block_trade,
    ts_ms: row.ts_ms,
  };
}

export function corsHeaders(req: Request): Record<string, string> {
  const allowed = (Deno.env.get("WHALE_TRADES_ALLOWED_ORIGINS") ?? "")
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

// Exported for the HIP-99 tests: the response-construction seam (gzip over
// 1KB via the shared helper; CORS headers untouched).
export function json(body: unknown, status: number, req: Request): Promise<Response> {
  return jsonBodyResponse(JSON.stringify(body), status, req, {
    "Content-Type": "application/json",
    ...corsHeaders(req),
  });
}

export async function handler(req: Request): Promise<Response> {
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

  // The anon key is sufficient: whale_trades grants SELECT to anon via RLS
  // (20261127000000_whale_trades.sql) — no service role on a public feed.
  const supabase = createClient(supabaseUrl, anonKey);
  const { data, error } = await supabase
    .from("whale_trades")
    .select("id, market_ticker, taker_outcome_side, count_fp, price_dollars, is_block_trade, ts_ms")
    .order("ts_ms", { ascending: false })
    .order("id", { ascending: false })
    .limit(8);
  if (error) {
    console.error(`whale_trades query failed: ${error.message}`);
    return json({ error: "failed to load whale trades" }, 500, req);
  }

  const trades: NormalizedWhaleTrade[] = [];
  for (const row of data ?? []) {
    try {
      trades.push(normalizeWhaleTrade(row as WhaleTradeRow));
    } catch (err) {
      // Fail visibly: an unnormalizable row is skipped and logged, never
      // returned with a guessed outcome and never fatal to the whole feed.
      console.error(
        `skipping whale trade id=${(row as WhaleTradeRow)?.id}: ${(err as Error).message}`,
      );
    }
  }
  return json(trades, 200, req);
}
