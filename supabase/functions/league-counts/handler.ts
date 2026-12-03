// Request handler for the /league-counts edge function. Lives in its own
// module (not index.ts) so index.test.ts can import it without triggering
// the top-level Deno.serve() in index.ts. See index.ts for the CORS and
// auth design notes.
//
// Returns per-league active/live game counts (HIP-64) as SQL aggregate
// COUNTs over kalshi_events — PostgREST head requests with count=exact issue
// SELECT count(*) server-side, so the response carries counts only, never
// event rows. Active = espn_status present and not STATUS_FINAL (future
// scheduled + in-progress included, matching the HIP-60 active-tab rule so
// the home count agrees with the league tab). Live = not STATUS_FINAL AND
// (ESPN live state present OR scheduled start in the past); the not-final
// gate applies to both clauses because the HIP-56 live-state columns freeze
// non-NULL at game end. The or-string lives in the exported pure function
// buildLiveFilter so the Deno tests pin it without a DB (the same testability
// trick as kalshi-events' filterEvents).
//
// HIP-76: successful responses are cached in-function for 5 minutes. The
// cache holds ONE serialized entry per handler instance (per isolate — the
// same accepted limitation as the HIP-59 in-memory rate limiter; there is no
// cross-isolate shared cache). A single entry suffices because the payload
// cannot vary by caller: same query, same anon key, no request input. Errors
// are never cached, and the env check runs before the cache lookup so a
// missing-env 500 stays visible. Every response carries
// `Cache-Control: max-age=300`.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { jsonBodyResponse } from "../_shared/compress.ts";

const LEAGUES = ["NBA", "NFL", "CFB"] as const;
type League = (typeof LEAGUES)[number];

type LeagueCounts = Record<League, { active: number; live: number }>;

const FINAL_STATUS = "STATUS_FINAL";

// 5-minute response cache (HIP-76): in-function TTL and the HTTP header the
// browser/CDN is told to honor.
const CACHE_TTL_MS = 300_000;
const CACHE_CONTROL = "max-age=300";

// PostgREST or-string for the live clause; the ISO timestamp is double-quoted
// because it contains reserved chars (colons, dots). The not-final gate is
// applied by the caller as a separate .neq() so it covers both clauses.
export function buildLiveFilter(nowIso: string): string {
  return `espn_period.not.is.null,espn_start_ts.lt."${nowIso}"`;
}

export function corsHeaders(req: Request): Record<string, string> {
  const allowed = (Deno.env.get("ME_ALLOWED_ORIGINS") ?? "")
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

// HIP-99: the shared helper decides compression per request, so the single
// cached UNCOMPRESSED body (see the cache below) correctly serves both
// Accept-Encoding variants. Cache-Control passes through unchanged.
function respondWithBody(body: string, status: number, req: Request): Promise<Response> {
  return jsonBodyResponse(body, status, req, {
    "Content-Type": "application/json",
    "Cache-Control": CACHE_CONTROL,
    ...corsHeaders(req),
  });
}

function json(body: unknown, status: number, req: Request): Promise<Response> {
  return respondWithBody(JSON.stringify(body), status, req);
}

// The four head-count queries (one per league per metric; PostgREST
// count=exact => SELECT count(*) server-side, so counts only, no event rows
// leave the DB). The anon key is sufficient: kalshi_events grants SELECT to
// anon via RLS (20261126000000_kalshi_events.sql) — no service role on a
// public feed. Throws on the first query error; the caller maps that to 500.
export async function queryLeagueCounts(
  supabaseUrl: string,
  anonKey: string,
): Promise<LeagueCounts> {
  const supabase = createClient(supabaseUrl, anonKey);
  const nowIso = new Date().toISOString();
  const queries = LEAGUES.flatMap((league) => [
    supabase
      .from("kalshi_events")
      .select("*", { count: "exact", head: true })
      .eq("league", league)
      .not("espn_status", "is", null)
      .neq("espn_status", FINAL_STATUS),
    supabase
      .from("kalshi_events")
      .select("*", { count: "exact", head: true })
      .eq("league", league)
      .neq("espn_status", FINAL_STATUS)
      .or(buildLiveFilter(nowIso)),
  ]);
  const results = await Promise.all(queries);
  const failed = results.find((r) => r.error);
  if (failed?.error) {
    throw new Error(failed.error.message);
  }
  const counts = {} as LeagueCounts;
  LEAGUES.forEach((league, i) => {
    counts[league] = {
      active: results[i * 2].count ?? 0,
      live: results[i * 2 + 1].count ?? 0,
    };
  });
  return counts;
}

export interface LeagueCountsHandlerOptions {
  fetchCounts?: typeof queryLeagueCounts; // injectable DB seam for tests
  now?: () => number; // injectable clock for deterministic TTL tests
  ttlMs?: number;
}

// Factory matching the createRateLimiter({ now }) convention: the cache lives
// in this closure, so each handler instance (each isolate) has its own entry.
export function createLeagueCountsHandler(options: LeagueCountsHandlerOptions = {}) {
  const fetchCounts = options.fetchCounts ?? queryLeagueCounts;
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS;

  // Single shared entry — the payload cannot vary by caller, so every caller
  // within the TTL gets the identical cached bytes.
  let cache: { body: string; expiresAt: number } | null = null;

  return async function handler(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { "Cache-Control": CACHE_CONTROL, ...corsHeaders(req) },
      });
    }
    if (req.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: {
          Allow: "GET, OPTIONS",
          "Cache-Control": CACHE_CONTROL,
          ...corsHeaders(req),
        },
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    if (!supabaseUrl || !anonKey) {
      // Names only, never values — makes "server misconfigured" self-diagnosing
      // from the function logs instead of a silent 500. Checked BEFORE the
      // cache lookup so a missing-env 500 is never masked by a warm cache.
      const missing = [
        supabaseUrl ? null : "SUPABASE_URL",
        anonKey ? null : "SUPABASE_ANON_KEY",
      ].filter(Boolean);
      console.error(`missing required env var(s): ${missing.join(", ")}`);
      return json({ error: "server misconfigured" }, 500, req);
    }

    if (cache && now() < cache.expiresAt) {
      return respondWithBody(cache.body, 200, req);
    }

    let counts: LeagueCounts;
    try {
      counts = await fetchCounts(supabaseUrl, anonKey);
    } catch (err) {
      console.error(
        `kalshi_events count query failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      // Errors are never cached — the next request retries the DB.
      return json({ error: "failed to load league counts" }, 500, req);
    }

    const body = JSON.stringify(counts);
    cache = { body, expiresAt: now() + ttlMs };
    return respondWithBody(body, 200, req);
  };
}

export const handler = createLeagueCountsHandler();
