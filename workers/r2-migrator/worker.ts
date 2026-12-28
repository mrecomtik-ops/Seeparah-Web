/**
 * SEPARATE, manually operated R2 migration Worker.
 *
 * Never deploy this in place of seeparah-web. No cron, no automatic database
 * changes, no public object URLs and no deletion endpoint. R2 is private.
 * Configure secrets and bucket before deployment; see docs/r2-migration.md.
 */
import {
  activateVerifiedBookArchive, writeVerifiedBookArchive,
  type ArchivedChunk, type EditionIdentity, type PrivateArchiveBucket,
} from "../../src/lib/r2-book-archive.server";
import {
  R2StorageStoppedError,
  R2_STOP_BYTES,
  assertBucketHasCapacity,
} from "../../src/lib/r2-storage-quota.server";

interface Env {
  SEEPARAH_BOOK_ARCHIVE: PrivateArchiveBucket;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  MIGRATION_ADMIN_TOKEN: string;
  R2_USAGE_API_TOKEN: string;
  R2_ACCOUNT_ID: string;
}
type PublishedBook = {
  id: string; status: string; content_classification: string;
  source_language: string; source_version: number; total_chunks: number;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MAX_CHUNKS = 10000;
const MAX_BYTES = 26 * 1024 * 1024;
const PAGE_SIZE = 500;

function reply(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

function isConfigured(env: Env): boolean {
  const bucket = env.SEEPARAH_BOOK_ARCHIVE as Partial<PrivateArchiveBucket> | undefined;
  return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY &&
    env.MIGRATION_ADMIN_TOKEN && env.R2_USAGE_API_TOKEN &&
    /^[a-f0-9]{32}$/iu.test(env.R2_ACCOUNT_ID) && bucket &&
    typeof bucket.get === "function" && typeof bucket.put === "function" &&
    typeof bucket.list === "function" && typeof bucket.delete === "function");
}

async function authorized(request: Request, env: Env): Promise<boolean> {
  const supplied = request.headers.get("authorization") ?? "";
  const expected = "Bearer " + env.MIGRATION_ADMIN_TOKEN;
  if (!supplied.startsWith("Bearer ") || supplied.length !== expected.length) return false;
  // Compare fixed-length SHA256 digests without early exit.
  const encode = (value: string) => new TextEncoder().encode(value);
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encode(supplied)),
    crypto.subtle.digest("SHA-256", encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let mismatch = 0;
  for (let index = 0; index < a.length; index++) mismatch |= a[index]! ^ b[index]!;
  return mismatch === 0;
}

/**
 * Account-level preflight: refuse to use more than one R2 bucket because
 * a single-bucket live scan cannot verify external uploads to other buckets.
 * The Cloudflare account metrics endpoint can lag: a fresh bucket scan
 * immediately before each PUT remains the authoritative byte counter.
 *
 * The R2_USAGE_API_TOKEN requires read-only R2 permission. No bearer token
 * or metric contents are logged.
 */
async function checkedAccountR2Usage(env: Env): Promise<number> {
  const base = "https://api.cloudflare.com/client/v4/accounts/" + env.R2_ACCOUNT_ID;
  const headers = { authorization: "Bearer " + env.R2_USAGE_API_TOKEN };
  const [bucketsResponse, bucketDetailsResponse, metricsResponse] = await Promise.all([
    fetch(base + "/r2/buckets", { headers, signal: AbortSignal.timeout(10_000) }),
    // The list endpoint returns only bucket names and creation dates. The
    // Standard/InfrequentAccess default belongs to the bucket detail API.
    fetch(base + "/r2/buckets/seeparah-book-archive", {
      headers, signal: AbortSignal.timeout(10_000),
    }),
    fetch(base + "/r2/metrics", { headers, signal: AbortSignal.timeout(10_000) }),
  ]);
  if (!bucketsResponse.ok || !bucketDetailsResponse.ok || !metricsResponse.ok) {
    throw new R2StorageStoppedError("Cannot verify account-wide R2 storage; uploads stopped");
  }
  const bucketDoc: unknown = await bucketsResponse.json();
  const bucketDetailsDoc: unknown = await bucketDetailsResponse.json();
  const metricsDoc: unknown = await metricsResponse.json();
  if (!bucketDoc || !bucketDetailsDoc || !metricsDoc ||
      typeof bucketDoc !== "object" || typeof bucketDetailsDoc !== "object" ||
      typeof metricsDoc !== "object") {
    throw new R2StorageStoppedError("Invalid account-level R2 metrics; uploads stopped");
  }
  const bucketBody = bucketDoc as { success?: boolean; result?: { buckets?: Array<{
    name?: string;
  }> } };
  const detailsBody = bucketDetailsDoc as { success?: boolean; result?: {
    name?: string; storage_class?: string;
  } };
  const metricsBody = metricsDoc as { success?: boolean; result?: Record<string, unknown> };
  if (bucketBody.success !== true || detailsBody.success !== true ||
      metricsBody.success !== true ||
      bucketBody.result?.buckets?.length !== 1 ||
      bucketBody.result.buckets[0]?.name !== "seeparah-book-archive" ||
      detailsBody.result?.name !== "seeparah-book-archive" ||
      detailsBody.result?.storage_class !== "Standard") {
    throw new R2StorageStoppedError(
      "R2 account contains an unverified bucket or storage class; uploads stopped",
    );
  }
  const metrics = metricsBody.result;
  const standard = metrics?.["standard"] as Record<string, unknown> | undefined;
  const infrequent = metrics?.["infrequentAccess"] as Record<string, unknown> | undefined;
  if (!standard || !infrequent) {
    throw new R2StorageStoppedError("R2 account usage totals missing; uploads stopped");
  }
  let total = 0;
  for (const kind of ["standard", "infrequentAccess"] as const) {
    const section = metrics?.[kind] as Record<string, unknown> | undefined;
    for (const state of ["uploaded", "published"]) {
      const item = section?.[state] as Record<string, unknown> | undefined;
      const size = item?.["payloadSize"];
      const metadataSize = item?.["metadataSize"];
      const objects = item?.["objects"];
      if (!Number.isSafeInteger(size) || !Number.isSafeInteger(metadataSize) ||
          !Number.isSafeInteger(objects) || Number(size) < 0 ||
          Number(metadataSize) < 0 || Number(objects) < 0) {
        throw new R2StorageStoppedError("R2 usage counters invalid; uploads stopped");
      }
      if (kind === "infrequentAccess" && Number(objects) > 0) {
        throw new R2StorageStoppedError(
          "Infrequent Access is not included in Standard's free allowance; uploads stopped",
        );
      }
      total += Number(size) + Number(metadataSize);
    }
  }
  if (!Number.isSafeInteger(total) || total >= R2_STOP_BYTES) {
    throw new R2StorageStoppedError("R2 account is at the storage stop threshold");
  }
  return total;
}

/**
 * R2 conditional-put lock serializes migration operations across Worker
 * isolates. An interrupted upload leaves the lock in place and therefore
 * FAILS CLOSED. Release it manually only after investigating the failed job.
 */
const R2_WRITER_LOCK = "book-text/_operator-upload-lock";
async function withExclusiveR2Writer<T>(
  bucket: PrivateArchiveBucket,
  task: () => Promise<T>,
): Promise<T> {
  const nonce = crypto.randomUUID();
  const acquired = await bucket.put(R2_WRITER_LOCK, nonce, {
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (!acquired) {
    throw new R2StorageStoppedError(
      "Another R2 migration is active (or a stale lock requires review); uploads stopped",
    );
  }
  try {
    return await task();
  } finally {
    // If delete fails, the remaining lock blocks all new writes. Never
    // unlock a different operation's nonce.
    const current = await bucket.get(R2_WRITER_LOCK);
    if (!current || await current.text() !== nonce) {
      throw new R2StorageStoppedError("R2 migration lock ownership changed; manual review required");
    }
    await bucket.delete(R2_WRITER_LOCK);
  }
}

async function supabaseRows(env: Env, table: string, query: URLSearchParams): Promise<unknown[]> {
  // The path is controlled by this Worker; never proxy arbitrary user URLs.
  const url = new URL("/rest/v1/" + table, env.SUPABASE_URL);
  url.search = query.toString();
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = new Headers({
    "apikey": key, "accept": "application/json", "cache-control": "no-store",
  });
  if (!key.startsWith("sb_secret_")) headers.set("authorization", "Bearer " + key);
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(25_000) });
  if (!response.ok) throw new Error("Supabase read failed with HTTP " + response.status);
  const data: unknown = await response.json();
  if (!Array.isArray(data)) throw new Error("Unexpected Supabase response");
  return data;
}

async function sourceBook(env: Env, bookId: string): Promise<PublishedBook> {
  const query = new URLSearchParams({
    select: "id,status,content_classification,source_language,source_version,total_chunks",
    id: "eq." + bookId, limit: "1",
  });
  const rows = await supabaseRows(env, "books", query);
  const row = rows[0] as Partial<PublishedBook> | undefined;
  // Pilot is deliberately restricted to published, ordinary literary texts.
  if (!row || row.id !== bookId || row.status !== "published" ||
      row.content_classification !== "general" ||
      typeof row.source_language !== "string" ||
      row.source_language.length === 0 ||
      !Number.isSafeInteger(row.source_version) ||
      !Number.isSafeInteger(row.total_chunks) ||
      (row.total_chunks ?? 0) <= 0 || (row.total_chunks ?? 0) > MAX_CHUNKS) {
    throw new Error("Edition is not an eligible complete published book");
  }
  return row as PublishedBook;
}

async function sourceChunks(env: Env, book: PublishedBook): Promise<ArchivedChunk[]> {
  const result: ArchivedChunk[] = [];
  let bytes = 0;
  for (let offset = 0; offset < MAX_CHUNKS; offset += PAGE_SIZE) {
    const query = new URLSearchParams({
      select: "chunk_index,content",
      book_id: "eq." + book.id,
      language: "eq." + book.source_language,
      source_version: "eq." + book.source_version,
      status: "eq.published", order: "chunk_index.asc",
      offset: String(offset), limit: String(PAGE_SIZE),
    });
    const page = await supabaseRows(env, "book_chunks", query);
    for (const raw of page) {
      const row = raw as Record<string, unknown>;
      const index = row["chunk_index"];
      const content = row["content"];
      // The migration refuses incomplete or reordered content rather than
      // making an attractive but truncated book appear safe to delete.
      if (typeof index !== "number" || index !== result.length ||
          typeof content !== "string") {
        throw new Error("Source chunks are incomplete, duplicated or unordered");
      }
      bytes += new TextEncoder().encode(content).byteLength;
      if (bytes > MAX_BYTES) throw new Error("Source archive exceeds migration memory budget");
      result.push({ chunk_index: index, content });
    }
    if (page.length < PAGE_SIZE) break;
  }
  if (result.length !== book.total_chunks) {
    throw new Error("Book chunk count differs from published edition metadata");
  }
  return result;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!isConfigured(env)) return reply({ error: "R2 migrator not configured" }, 503);
    if (!await authorized(request, env)) return reply({ error: "Unauthorized" }, 401);
    if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
    const path = new URL(request.url).pathname;
    if (path !== "/mirror" && path !== "/activate") return reply({ error: "Not found" }, 404);

    // Fail closed on untrusted arguments and avoid logging source text.
    let input: Record<string, unknown>;
    try {
      if (Number(request.headers.get("content-length") ?? "0") > 4096) {
        return reply({ error: "Body too large" }, 413);
      }
      const body = await request.text();
      if (body.length > 4096) return reply({ error: "Body too large" }, 413);
      const parsed: unknown = JSON.parse(body);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return reply({ error: "Expected object" }, 400);
      }
      input = parsed as Record<string, unknown>;
    } catch {
      return reply({ error: "Malformed JSON" }, 400);
    }
    const bookId = input["bookId"];
    if (typeof bookId !== "string" || !UUID.test(bookId)) {
      return reply({ error: "Invalid book id" }, 400);
    }

    try {
      const accountBytes = await checkedAccountR2Usage(env);
      // Before even acquiring the lock, reject at (or beyond) the storage
      // threshold, including reserve for the lock object.
      await assertBucketHasCapacity(env.SEEPARAH_BOOK_ARCHIVE, 64, accountBytes);
      return await withExclusiveR2Writer(env.SEEPARAH_BOOK_ARCHIVE, async () => {
        const book = await sourceBook(env, bookId);
        const identity: EditionIdentity = {
          bookId: book.id, language: book.source_language, sourceVersion: book.source_version,
        };
        const rows = await sourceChunks(env, book);
        // Recheck Cloudflare usage AFTER acquiring the lock and fetching
        // the manuscript. An account/bucket error stops all writes.
        const measuredBytes = await checkedAccountR2Usage(env);
        const proof = await writeVerifiedBookArchive(
          env.SEEPARAH_BOOK_ARCHIVE, identity, rows, measuredBytes,
        );
        if (path === "/activate") {
          if (input["approval"] !== "ACTIVATE_VERIFIED_R2_ARCHIVE" ||
              input["expectedSha256"] !== proof.sha256) {
            return reply({ error: "Explicit matching checksum and activation approval required" }, 409);
          }
          await activateVerifiedBookArchive(
            env.SEEPARAH_BOOK_ARCHIVE, identity, proof.sha256, measuredBytes,
          );
        }
        return reply({
          bookId, sourceVersion: identity.sourceVersion, language: identity.language,
          sha256: proof.sha256, chunkCount: proof.chunks,
          archiveKey: proof.key, activated: path === "/activate",
        });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown migration failure";
      console.error("[r2-migration] safe fail", bookId, message);
      if (error instanceof R2StorageStoppedError) {
        return reply({ error: "R2 upload stopped by storage safety guard" }, 507);
      }
      // Never leak credentials or source text to the requesting client.
      return reply({ error: "R2 copy or validation failed; see Worker logs" }, 422);
    }
  },
};
