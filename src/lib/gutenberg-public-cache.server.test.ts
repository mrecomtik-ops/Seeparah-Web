import { afterEach, describe, expect, it, vi } from "vitest";
import { cachedPublicGutenbergMetadata } from "./gutenberg-public-cache.server";

const request = new Request("https://seeparah.com/api/gutenberg/published-books.json?page=1");
afterEach(() => vi.unstubAllGlobals());

describe("Gutenberg public metadata caching", () => {
  it("reuses a successful anonymous page without another D1 request", async () => {
    let saved: Response | undefined;
    const match = vi.fn(async () => saved?.clone());
    const put = vi.fn(async (_request: Request, response: Response) => {
      saved = response.clone();
    });
    vi.stubGlobal("caches", { default: { match, put } });
    const load = vi.fn(async () => new Response(JSON.stringify({ total: 3, items: [] }), {
      status: 200, headers: { "content-type": "application/json" },
    }));
    const a = await cachedPublicGutenbergMetadata(request, load);
    const b = await cachedPublicGutenbergMetadata(request, load);
    expect((await a.json()).total).toBe(3);
    expect((await b.json()).total).toBe(3);
    expect(load).toHaveBeenCalledTimes(1);
    expect(match).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenCalledTimes(1);
    expect(saved?.headers.get("cache-control")).toBe("public, max-age=1800");
  });
  it("never caches quota-limit failures", async () => {
    const put = vi.fn(async () => undefined);
    vi.stubGlobal("caches", { default: { match: async () => undefined, put } });
    const load = vi.fn(async () => new Response("D1 temporarily unavailable", { status: 503 }));
    expect((await cachedPublicGutenbergMetadata(request, load)).status).toBe(503);
    expect((await cachedPublicGutenbergMetadata(request, load)).status).toBe(503);
    expect(load).toHaveBeenCalledTimes(2);
    expect(put).not.toHaveBeenCalled();
  });
});
