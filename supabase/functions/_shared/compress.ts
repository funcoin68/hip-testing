// Shared gzip compression for JSON edge-function responses (HIP-99).
//
// One helper, five callers (kalshi-events, whale-trades, event-whale-trades,
// league-counts, me — imported cross-function as ../_shared/compress.ts, the
// same pattern as ../_shared/rate-limit.ts): five identical copies of this
// logic would be five bug surfaces. The rule:
//
//   - Bodies under GZIP_MIN_BYTES (1KB, matching the `compression` package's
//     `1kb` default that `next start` uses, so the edge functions and the web
//     app share one threshold) are returned plain, headers untouched.
//   - At/over the threshold the response is compressible: Vary gains
//     Accept-Encoding (merged with any existing Vary, e.g. CORS's
//     Vary: Origin), and when the request's Accept-Encoding accepts gzip the
//     body is gzipped eagerly to bytes and Content-Encoding: gzip is set.
//
// Eager bytes, not a streamed body, so tests can assert byte-identity and no
// stale Content-Length can leak. Compression is decided per request, so a
// cached uncompressed body (league-counts) correctly serves both AE variants.
// Deno 2 (supabase/config.toml edge_runtime.deno_version) fully supports
// CompressionStream/DecompressionStream.

export const GZIP_MIN_BYTES = 1024;

// Parse the request's Accept-Encoding for a usable gzip token: an exact
// `gzip` match or the `*` wildcard, with `;q=0` honored as an explicit
// refusal. Per RFC 9110 §12.5.3 an explicit coding match takes precedence
// over the wildcard, so `gzip;q=0, *` still refuses gzip. Deterministic
// string parsing — no header value is trusted beyond the token/q grammar.
export function acceptsGzip(req: Request): boolean {
  const header = req.headers.get("accept-encoding");
  if (!header) return false;
  let wildcard = false;
  for (const entry of header.split(",")) {
    const [token, ...params] = entry.trim().split(";");
    const coding = token.trim().toLowerCase();
    if (coding !== "gzip" && coding !== "*") continue;
    const qParam = params.map((p) => p.trim()).find((p) => /^q=/i.test(p));
    const refused = qParam !== undefined && Number(qParam.slice(2)) === 0;
    if (coding === "gzip") return !refused; // explicit coding wins over '*'
    if (!refused) wildcard = true;
  }
  return wildcard;
}

// Response's BodyInit requires an ArrayBuffer-backed view (TS 5.7+ generic
// ArrayBuffer typing); new Uint8Array(...) copies into one.
async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Response(new Uint8Array(bytes)).body!.pipeThrough(
    new CompressionStream("gzip"),
  );
  return new Uint8Array(await new Response(stream).bytes());
}

// Build a JSON response from an already-serialized body, applying the HIP-99
// rule above. `headers` carries the caller's Content-Type, CORS, and
// Cache-Control headers and passes through unchanged (under the threshold) or
// extended with Vary/Content-Encoding (at/over it) — never dropped.
export async function jsonBodyResponse(
  serialized: string,
  status: number,
  req: Request,
  headers: Record<string, string>,
): Promise<Response> {
  const bytes = new TextEncoder().encode(serialized);
  if (bytes.byteLength < GZIP_MIN_BYTES) {
    return new Response(serialized, { status, headers });
  }
  const out: Record<string, string> = { ...headers };
  const varyKey = Object.keys(out).find((k) => k.toLowerCase() === "vary");
  if (varyKey === undefined) {
    out["Vary"] = "Accept-Encoding";
  } else if (!out[varyKey].toLowerCase().includes("accept-encoding")) {
    out[varyKey] = `${out[varyKey]}, Accept-Encoding`;
  }
  if (!acceptsGzip(req)) {
    return new Response(serialized, { status, headers: out });
  }
  out["Content-Encoding"] = "gzip";
  return new Response(await gzipBytes(bytes), { status, headers: out });
}
