import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { seeparahScheduledTask } from "./lib/cron-job-routing";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

type ScheduledContext = {
  waitUntil(promise: Promise<unknown>): void;
};

async function runScheduledTranslationWork() {
  try {
    const { processDueJobs } = await import("./lib/translation.server");
    const results = await processDueJobs(3, 3);
    if (results.length > 0) {
      console.log("[translation-cron]", JSON.stringify(results));
    }
  } catch (error) {
    console.error("[translation-cron] scheduled processing failed", error);
  }
}

/** Cloudflare cron must avoid loading both large Gutenberg import modules
 * when editorial operations have paused the importer. This is a cheap,
 * fail-closed DB gate: it never re-enables acquisition or skips any content,
 * provenance or rights validation when the importer is later resumed. */
async function runScheduledGutenbergWork(env: unknown): Promise<void> {
  // A new source can be published even while Supabase Free is read-only:
  // its full manuscript goes to private R2, reviewed metadata to D1.
  // No rights determination is inferred from mere catalogue presence.
  try {
    // Initialize the pending queue, then reconcile it once per UTC day.
    const { ensureGutenbergVerifiedCandidateIndex } = await import(
      "./lib/admin/gutenberg-d1-query-index.server");
    await ensureGutenbergVerifiedCandidateIndex(env);
    const { importOneVerifiedGutenbergToR2D1 } = await import(
      "./lib/admin/gutenberg-r2-d1-import.server");
    const result = await importOneVerifiedGutenbergToR2D1(env);
    if (result === "published") {
      console.log("[gutenberg] verified R2+D1 publication succeeded");
    }
    if (result === "idle") {
      // The previously missing intake stage. One independent official RDF
      // and Gutendex rights check per minute; the next minute can publish
      // an eligible verified source from R2 without touching Postgres.
      const { screenOneGutenbergSource } = await import(
        "./lib/admin/gutenberg-rights-screen.server");
      await screenOneGutenbergSource(env);
    }
    // Legacy Supabase importer is explicitly disabled while the database
    // is over its Free disk limit. Re-enable only after disk recovery and QA.
    if ((env as Record<string, unknown> | null)
      ?.["SEEPARAH_LEGACY_GUTENBERG_IMPORT_ENABLED"] !== "true") return;
  } catch (error) {
    console.error("[gutenberg] verified R2+D1 import failed",
      error instanceof Error ? error.message : "unknown");
    return; // Fail closed; never bypass the D1/R2 review gate.
  }
  try {
    const { supabaseAdmin } = await import("./integrations/supabase/client.server");
    // The importer settings table was added after the generated public
    // Supabase client types, so narrow this read explicitly (fail closed).
    type SettingsClient = { from(table: "gutenberg_autopilot_settings"): {
      select(columns: "enabled"): { eq(column: "id", value: number): {
        maybeSingle(): Promise<{
          data: { enabled: boolean } | null;
          error: { message: string } | null;
        }>;
      } };
    } };
    const settingsDb = supabaseAdmin as unknown as SettingsClient;
    const { data, error } = await settingsDb.from("gutenberg_autopilot_settings")
      .select("enabled").eq("id", 1).maybeSingle();
    if (error) throw new Error(error.message);
    if (data?.enabled !== true) return;
    // A free Worker invocation has a strict external subrequest budget.
    // When there is a queued job, spend this invocation ONLY on importing
    // that source. The queue is refilled on the next minute after it drains;
    // recovery and other background services have independent cron events.
    const {data:queued,error:queueError}=await (supabaseAdmin as any)
      .from("gutenberg_import_jobs").select("id").eq("status","queued")
      .order("id").limit(1).maybeSingle();
    if(queueError)throw new Error("Gutenberg queue readiness: "+queueError.message);
    if(queued){
      const {processGutenbergImportQueueOnce}=await import("./lib/admin/gutenberg-fast-import.server");
      await processGutenbergImportQueueOnce();
    }else{
      const {runGutenbergAutopilotOnce}=await import("./lib/admin/gutenberg-autopilot.server");
      await runGutenbergAutopilotOnce();
    }
  } catch (error) {
    console.error("[gutenberg] scheduled acquisition error", error);
  }
}

/** A short, source-exact recovery task keeps a long Gutenberg network import
 * from stranding fully audited, approved editions in "processing".
 * Never bypass source hashes, live DB readback or the publication gate.
 */
async function runScheduledInterruptedGutenbergRecovery():Promise<void>{
  try {
    const {supabaseAdmin}=await import("./integrations/supabase/client.server");
    const {data,error}=await (supabaseAdmin as any)
      .from("gutenberg_autopilot_settings").select("enabled").eq("id",1).maybeSingle();
    if(error||data?.enabled!==true)return;
    const {recoverOneInterruptedGutenbergPublication}=await import(
      "./lib/admin/gutenberg-interrupted-publication.server");
    await recoverOneInterruptedGutenbergPublication();
  }catch(error){
    console.error("[gutenberg-recovery] scheduled verified resume failed",error);
  }
}

/** Source-archive reconciliation runs independently of source importing.
 * Gutenberg import can take multiple remote network retries, so a slow
 * importer must never starve the bounded legacy SHA-matching repair.
 * Disabling acquisition also disables this optional source-file fetcher.
 */
async function runScheduledR2BookMirror(env: unknown): Promise<void> {
  try {
    const { mirrorOnePublishedBookToR2 } = await import(
      "./lib/admin/r2-archive-mirror.server");
    // Only invoked by Cloudflare's internal cron; no HTTP endpoint.
    await mirrorOnePublishedBookToR2(env);
  } catch (error) {
    console.error("[r2-mirror] safe scheduled migration failed",
      error instanceof Error ? error.message : "unknown");
  }
}

async function runScheduledLegacyArchiveRepair(): Promise<void> {
  try {
    const { supabaseAdmin } = await import("./integrations/supabase/client.server");
    const {data,error}=await (supabaseAdmin as any)
      .from("gutenberg_autopilot_settings").select("enabled").eq("id",1).maybeSingle();
    if(error || data?.enabled!==true)return;
    const { reconcileOneLegacyGutenbergArchive } =
      await import("./lib/admin/gutenberg-legacy-archive-reconcile.server");
    await reconcileOneLegacyGutenbergArchive();
  } catch(error) {
    console.error("[gutenberg-archive] independent scheduled repair failed",error);
  }
}

/** Opportunistically archive verified Gutenberg covers to Seeparah Storage.
 * The public Gutenberg source link is only a temporary verified fallback;
 * copy exact bytes from the authorized mirrors before relying on storage.
 */
async function runScheduledVerifiedCoverCache(): Promise<void> {
  try {
    const { archiveVerifiedGutenbergCoversOnce } =
      await import("./lib/admin/gutenberg-cover-cache.server");
    await archiveVerifiedGutenbergCoversOnce();
  } catch (error) {
    console.error("[gutenberg-covers] verified source cache failed", error);
  }
}

/** Independent 75k+ Gutenberg metadata discovery. This NEVER changes a
 * book's publication, rights, edition, or reader source, and does not require
 * enabling the provenance-gated publication importer. */
async function runScheduledGutenbergDiscovery(env: unknown): Promise<void> {
  // While Supabase Free is read-only, keep a separate D1 metadata copy of
  // the 78k official Gutenberg inventory. D1 copy is not publication.
  // Avoid combining D1 writes with source discovery in one Free invocation.
  try {
    const { stageGutenbergCatalogOnce } = await import(
      "./lib/admin/gutenberg-d1-stage.server");
    if (await stageGutenbergCatalogOnce(env) === "copied") return;
  } catch (error) {
    console.error("[gutenberg-d1-stage] safe metadata checkpoint failed",
      error instanceof Error ? error.message : "unknown");
  }
  try {
    const { supabaseAdmin } = await import("./integrations/supabase/client.server");
    const client = supabaseAdmin as any;
    const { data, error } = await client.from("gutenberg_discovery_state")
      .select("enabled").eq("id", 1).maybeSingle();
    if (error || data?.enabled !== true) return;
    const { runGutenbergFullDiscoveryOnce } =
      await import("./lib/admin/gutenberg-full-catalog.server");
    await runGutenbergFullDiscoveryOnce();
  } catch (error) {
    console.error("[gutenberg-discovery] scheduled metadata inventory error", error);
  }
}

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self' https://accounts.google.com",
  "script-src 'self' 'unsafe-inline'",
  // CSP3: never permit HTML event-handler attributes even while the
  // TanStack SSR hydration stream still needs its inline bootstrapping.
  "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://accounts.google.com https://oauth2.googleapis.com https://raw.githubusercontent.com",
  "frame-src https://accounts.google.com",
  "worker-src 'self' blob:",
  "upgrade-insecure-requests",
].join("; ");

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      const url = new URL(request.url);
      // Preserve the established PNG favicon for clients requesting the
      // legacy favicon.ico route; never return a misleading HTML 404.
      if (url.pathname === "/favicon.ico") {
        return withSecurityHeaders(new Response(null, {
          status: 308, headers: { Location: "/favicon.png" },
        }));
      }
      if (url.pathname.startsWith("/api/mobile/v1/")) {
        const {serveMobileApi}=await import("./lib/mobile-api.server");
        return withSecurityHeaders(await serveMobileApi(request));
      }
      if (url.pathname === "/api/gutenberg-catalog.json") {
        const { serveGutenbergCatalog } = await import("./lib/gutenberg-catalog-public.server");
        return withSecurityHeaders(await serveGutenbergCatalog(request, env));
      }
      const verifiedEdition = /^\/api\/gutenberg\/verified\/([1-9][0-9]{0,6})$/.exec(url.pathname);
      if (verifiedEdition) {
        const { serveVerifiedGutenbergBook } = await import("./lib/gutenberg-r2-reader.server");
        return withSecurityHeaders(await serveVerifiedGutenbergBook(
          request, env, verifiedEdition[1]!,
        ));
      }
      if (url.pathname === "/api/gutenberg/verified-count") {
        const { serveD1PublishedCount } = await import("./lib/gutenberg-r2-reader.server");
        const { cachedPublicGutenbergMetadata } = await import("./lib/gutenberg-public-cache.server");
        return withSecurityHeaders(await cachedPublicGutenbergMetadata(request, () => serveD1PublishedCount(env)));
      }
      if (url.pathname === "/api/gutenberg/published-recent.json") {
        const { serveD1PublishedRecent } = await import("./lib/gutenberg-r2-reader.server");
        const { cachedPublicGutenbergMetadata } = await import("./lib/gutenberg-public-cache.server");
        return withSecurityHeaders(await cachedPublicGutenbergMetadata(request, () => serveD1PublishedRecent(env)));
      }
      if (url.pathname === "/api/gutenberg/published-books.json") {
        const { servePublishedGutenbergIndex } = await import("./lib/gutenberg-published-index.server");
        const { cachedPublicGutenbergMetadata } = await import("./lib/gutenberg-public-cache.server");
        return withSecurityHeaders(await cachedPublicGutenbergMetadata(request, () => servePublishedGutenbergIndex(request, env)));
      }
      if (url.pathname === "/api/catalog-qa-public.json") {
        const { servePublicCatalogQa } = await import("./lib/catalog-qa-public.server");
        return withSecurityHeaders(await servePublicCatalogQa(request));
      }
      if (url.pathname === "/api/platform-usage") {
        const { handlePlatformUsageRequest } = await import("./lib/platform-usage.server");
        return withSecurityHeaders(await handlePlatformUsageRequest(request, env));
      }
      if (url.pathname === "/sitemap.xml") {
        const { getSitemapIndex } = await import("./lib/sitemap-partitions.server");
        return withSecurityHeaders(await getSitemapIndex());
      }
      if (url.pathname === "/sitemaps/static.xml") {
        const { getStaticSitemap } = await import("./lib/sitemap-partitions.server");
        return withSecurityHeaders(getStaticSitemap());
      }
      const partition = /^\/sitemaps\/(books|research)-([1-9]\d{0,2})\.xml$/.exec(url.pathname);
      if (partition) {
        const { getSitemapPartition } = await import("./lib/sitemap-partitions.server");
        const kind = partition[1] === "books" ? "books" : "research";
        return withSecurityHeaders(await getSitemapPartition(kind, Number(partition[2])));
      }

      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return withSecurityHeaders(await normalizeCatastrophicSsrResponse(response));
    } catch (error) {
      console.error(error);
      return withSecurityHeaders(
        new Response(renderErrorPage(), {
          status: 500,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    }
  },

  scheduled(controller: {cron:string;scheduledTime:number}, env: unknown, ctx: ScheduledContext) {
    // Each Cron Trigger is a *separate invocation* with its own 50-subrequest
    // budget on Workers Free. Calling six waitUntil() jobs from a single
    // once-per-minute event exhausted that shared budget mid-publication.
    // Routes are explicit and fail-closed on unknown schedules.
    const task=seeparahScheduledTask(controller.cron,controller.scheduledTime);
    switch(task){
      case "gutenberg-import":
        ctx.waitUntil(runScheduledGutenbergWork(env));
        break;
      case "gutenberg-recovery":
        ctx.waitUntil(runScheduledInterruptedGutenbergRecovery());
        break;
      case "r2-book-mirror":
        ctx.waitUntil(runScheduledR2BookMirror(env));
        break;
      case "translations":
        ctx.waitUntil(runScheduledTranslationWork());
        break;
      case "legacy-archive":
        ctx.waitUntil(runScheduledLegacyArchiveRepair());
        // Use a non-import slot so catalogue maintenance cannot consume the
        // publication job's subrequest budget. Leave the retention slot alone.
        if ([0, 35].includes(new Date(controller.scheduledTime).getUTCMinutes())) {
          ctx.waitUntil(import("./lib/gutenberg-snapshot.server")
            .then(({refreshGutenbergSnapshot}) => refreshGutenbergSnapshot(env))
            .catch(error => console.error("[gutenberg-snapshot] refresh failed", String(error))));
        }
        break;
      case "cover-cache":
        ctx.waitUntil(runScheduledVerifiedCoverCache());
        break;
      case "catalogue-discovery":
        ctx.waitUntil(runScheduledGutenbergDiscovery(env));
        break;
      case "retention":
        ctx.waitUntil(import("./lib/platform-usage.server")
          .then(({prunePlatformUsage})=>prunePlatformUsage(env))
          .catch((error)=>console.error("[usage] retention error",error)));
        break;
      default:
        console.warn("[cron] unsupported Seeparah trigger",controller.cron);
    }
  },
};
