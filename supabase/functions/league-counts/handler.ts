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

import { createClient } from "jsr:@supabase/supabase-js@2";

const LEAGUES = ["NBA", "NFL"] as const;
type League = (typeof LEAGUES)[number];

const FINAL_STATUS = "STATUS_FINAL";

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
  const nowIso = new Date().toISOString();

  // One head-count query per league per metric (PostgREST count=exact =>
  // SELECT count(*) server-side); counts only, no event rows leave the DB.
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
    console.error(`kalshi_events count query failed: ${failed.error.message}`);
    return json({ error: "failed to load league counts" }, 500, req);
  }

  const counts = {} as Record<League, { active: number; live: number }>;
  LEAGUES.forEach((league, i) => {
    counts[league] = {
      active: results[i * 2].count ?? 0,
      live: results[i * 2 + 1].count ?? 0,
    };
  });
  return json(counts, 200, req);
}
