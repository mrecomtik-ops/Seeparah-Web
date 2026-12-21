/**
 * Bound D1 reads from public Gutenberg discovery routes.
 * Cloudflare's per-POP Cache API serves successful, anonymous bibliographic
 * results without querying D1 on every page visit. Failed reads are NEVER
 * cached; a quota reset can restore the site without manual intervention.
 * This deliberately does not cache private manuscript payloads or auth.
 */
type EdgeCache = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
};

type EdgeCacheRuntime = { caches?: { default?: EdgeCache } };

export async function cachedPublicGutenbergMetadata(
  request: Request,
  run: () => Promise<Response>,
): Promise<Response> {
  if (request.method !== "GET") return run();
  const cache = (globalThis as unknown as EdgeCacheRuntime).caches?.default;
  if (!cache) return run();
  // Keep every search/filter/sort page isolated. GET requests never contain
  // reader or account credentials; the public routes are authorization-free.
  const key = new Request(request.url, { method: "GET" });
  try {
    const hit = await cache.match(key);
    if (hit) return hit;
  } catch (error) {
    console.warn("[gutenberg-cache] lookup unavailable",
      error instanceof Error ? error.message : "unknown");
  }
  const response = await run();
  if (!response.ok) return response;
  // 30-minute edge freshness is acceptable for catalogue *metadata*. The
  // reader still checks rights and immutable R2 SHA-256 on every open.
  try {
    const stored = response.clone();
    stored.headers.set("cache-control", "public, max-age=1800");
    await cache.put(key, stored);
  } catch (error) {
    console.warn("[gutenberg-cache] store unavailable",
      error instanceof Error ? error.message : "unknown");
  }
  return response;
}
