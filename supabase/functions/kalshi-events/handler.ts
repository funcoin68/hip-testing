// Request handler for the /kalshi-events edge function. Lives in its own
// module (not index.ts) so index.test.ts can import it without triggering
// the top-level Deno.serve() in index.ts. See index.ts for the CORS and
// auth design notes.
//
// Serves the web app's NBA/NFL/CFB league tabs from kalshi_events. League is the
// indexed kalshi_events.league column (HIP-63), filtered with an equality
// predicate server-side; NULL-league rows (tickers matching no known series)
// never match. Tab rules (HIP-60): active = espn_status is not
// STATUS_FINAL; finished = STATUS_FINAL with espn_start_ts (the SCHEDULED
// start, per the AC) inside the trailing 48 hours. Rows with NULL
// espn_status or NULL espn_start_ts (no ESPN match yet) render no start
// time and are excluded from both tabs. The filtering rule lives in the
// exported pure function filterEvents so the Deno tests pin it without a DB
// (the same testability trick as whale-trades' normalizeWhaleTrade).

import { createClient } from "jsr:@supabase/supabase-js@2";

const LEAGUES = new Set(["NBA", "NFL", "CFB"]);

type Tab = "active" | "finished";
const TABS = new Set<Tab>(["active", "finished"]);

const FINAL_STATUS = "STATUS_FINAL";
const FINISHED_WINDOW_MS = 48 * 3600 * 1000;

export interface KalshiEventRow {
  event_ticker: string;
  title: string;
  away_team: string;
  home_team: string;
  espn_start_ts: string | null;
  espn_status: string | null;
  espn_end_ts: string | null;
  url: string | null;
  league: string | null;
  espn_period: number | null;
  espn_time_remaining: string | null;
  espn_home_score: number | null;
  espn_away_score: number | null;
  whale_home_volume: number;
  whale_away_volume: number;
}

export function filterEvents(
  rows: KalshiEventRow[],
  league: string,
  tab: Tab,
  nowMs: number,
): KalshiEventRow[] {
  // League equality first: strict !== excludes NULL-league rows. The SQL
  // .eq("league", ...) already applies this server-side (the indexed
  // predicate); repeating it here keeps the rule pinned in the pure,
  // DB-free test seam.
  const inLeague = rows.filter((r) => r.league === league);
  // NULL start/status means no ESPN match yet: no start time to render, so
  // the row is excluded from both tabs.
  const started = inLeague.filter((r) => r.espn_start_ts !== null && r.espn_status !== null);
  if (tab === "active") {
    return started
      .filter((r) => r.espn_status !== FINAL_STATUS)
      .sort((a, b) => Date.parse(a.espn_start_ts!) - Date.parse(b.espn_start_ts!));
  }
  return started
    .filter(
      (r) =>
        r.espn_status === FINAL_STATUS &&
        Date.parse(r.espn_start_ts!) >= nowMs - FINISHED_WINDOW_MS,
    )
    .sort((a, b) => Date.parse(b.espn_start_ts!) - Date.parse(a.espn_start_ts!));
}

export interface PublicEventRow {
  event_ticker: string;
  title: string;
  away_team: string;
  home_team: string;
  espn_start_ts: string | null;
  espn_status: string | null;
  espn_end_ts: string | null;
  url: string | null;
  espn_period: number | null;
  espn_time_remaining: string | null;
  espn_home_score: number | null;
  espn_away_score: number | null;
  whale_home_volume: number;
  whale_away_volume: number;
}

// HIP-77: whale volumes are stored rounded to 2dp; round again here so a
// row written before the HIP-77 migration still serves at most 2 decimals.
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// The response contract predates the league column: league is selected for
// filtering but never serialized. This is the single place the public shape
// is defined, so a column added to the select list cannot leak into the
// payload.
export function toPublicRow(row: KalshiEventRow): PublicEventRow {
  return {
    event_ticker: row.event_ticker,
    title: row.title,
    away_team: row.away_team,
    home_team: row.home_team,
    espn_start_ts: row.espn_start_ts,
    espn_status: row.espn_status,
    espn_end_ts: row.espn_end_ts,
    url: row.url,
    espn_period: row.espn_period,
    espn_time_remaining: row.espn_time_remaining,
    espn_home_score: row.espn_home_score,
    espn_away_score: row.espn_away_score,
    whale_home_volume: round2(row.whale_home_volume),
    whale_away_volume: round2(row.whale_away_volume),
  };
}

export function corsHeaders(req: Request): Record<string, string> {
  const allowed = (Deno.env.get("KALSHI_EVENTS_ALLOWED_ORIGINS") ?? "")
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

function json(body: unknown, status: number, req: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(req) },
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

  const params = new URL(req.url).searchParams;
  const league = params.get("league") ?? "";
  const tab = params.get("tab") ?? "";
  if (!LEAGUES.has(league) || !TABS.has(tab as Tab)) {
    return json(
      { error: "invalid params: league must be NBA|NFL|CFB, tab must be active|finished" },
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

  // The anon key is sufficient: kalshi_events grants SELECT to anon via RLS
  // (20261126000000_kalshi_events.sql) — no service role on a public feed.
  const supabase = createClient(supabaseUrl, anonKey);
  const { data, error } = await supabase
    .from("kalshi_events")
    .select("event_ticker, title, away_team, home_team, espn_start_ts, espn_status, espn_end_ts, url, league, espn_period, espn_time_remaining, espn_home_score, espn_away_score, whale_home_volume, whale_away_volume")
    .eq("league", league);
  if (error) {
    console.error(`kalshi_events query failed: ${error.message}`);
    return json({ error: "failed to load kalshi events" }, 500, req);
  }

  const events = filterEvents((data ?? []) as KalshiEventRow[], league, tab as Tab, Date.now());
  return json(events.map(toPublicRow), 200, req);
}
