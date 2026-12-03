// Shared helpers for the per-function HIP-99 gzip tests (kalshi-events,
// whale-trades, me, league-counts index.test.ts): one >=1KB payload and one
// gunzip round-trip so the copies cannot drift. Test-only — no handler
// imports this module.

export const BIG_PAYLOAD = { data: "x".repeat(2048) };

export async function gunzipText(res: Response): Promise<string> {
  const stream = res.body!.pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}
