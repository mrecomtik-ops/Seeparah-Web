/**
 * A read-only Supabase -> D1 COPY of the full Gutenberg source inventory.
 *
 * Does not publish books, change rights statuses, or add public reading
 * endpoints. D1 remains a staging catalogue until separately tested and
 * connected to verified R2 editions. No Supabase write is required.
 *
 * All rows are inserted by one bound JSON parameter via json_each(), not
 * string-interpolated SQL. A D1 batch atomically advances the source cursor
 * only if that batch's inserts succeed.
 */
export const D1_CATALOG_BATCH_SIZE = 250;
export const D1_CATALOG_FREE_BYTES = 500_000_000;
export const D1_CATALOG_STOP_BYTES = 475_000_000;
/**
 * D1's query API rejects PRAGMA page_count/page_size with SQLITE_AUTH.
 * Maintain a transactionally committed conservative budget instead:
 * 8x actual incoming JSON bytes, at least 2,048 bytes per new source row.
 * This is NOT a provider-reported disk size. Pause and inspect real D1
 * metrics periodically; never represent the estimate as exact usage.
 */
export const D1_CATALOG_JSON_MULTIPLIER = 8;
export const D1_CATALOG_RECORD_MINIMUM_BYTES = 2048;

export function estimateD1BatchBytes(jsonBytes: number, rows: number): number {
  if (!Number.isSafeInteger(jsonBytes) || jsonBytes < 0 ||
      !Number.isSafeInteger(rows) || rows < 0) {
    throw new Error("Invalid source batch size; D1 staging paused");
  }
  return Math.max(jsonBytes * D1_CATALOG_JSON_MULTIPLIER,
    rows * D1_CATALOG_RECORD_MINIMUM_BYTES);
}

interface D1Statement {
  bind(...args: (string | number | null)[]): D1Statement;
  first<T = unknown>(): Promise<T | null>;
}
interface D1DB {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<Array<{
    success: boolean;
    meta?: { changes?: number; rows_written?: number };
  }>>;
}

type SourceRow = {
  gutenberg_id: number;
  title: string;
  author_raw: string | null;
  language_codes: string[] | null;
  catalog_url: string;
  source_type: string | null;
  catalog_issued: string | null;
  catalog_sha256: string | null;
  rights_status: string | null;
};
type ControlRow = {
  last_checked_id: number;
  paused: number;
  estimated_storage_bytes: number;
};

const SQL_COPY = `INSERT OR IGNORE INTO gutenberg_catalog_sources (
  gutenberg_id, title, authors, languages, source_catalog_url, source_type,
  catalog_issued, catalog_fingerprint, rights_status
) SELECT
  CAST(json_extract(value,'$.id') AS INTEGER),
  json_extract(value,'$.title'),
  json_extract(value,'$.authors'),
  json_extract(value,'$.languages'),
  json_extract(value,'$.url'),
  json_extract(value,'$.type'),
  json_extract(value,'$.issued'),
  json_extract(value,'$.fingerprint'),
  json_extract(value,'$.rights')
FROM json_each(?)`;

const SOURCE_TABLE = "gutenberg_catalog_inventory" as const;

export type D1CopyRecord = {
  id: number; title: string; authors: string; languages: string;
  url: string; type: string; issued: string; fingerprint: string;
  rights: "unreviewed" | "verified" | "hold" | "rejected";
};

export function prepareD1CatalogBatch(rows: SourceRow[]): D1CopyRecord[] {
  let previous = 0;
  const ready: D1CopyRecord[] = [];
  for (const row of rows) {
    if (!Number.isSafeInteger(row.gutenberg_id) || row.gutenberg_id <= previous ||
        typeof row.title !== "string" || row.title.trim().length < 1 ||
        typeof row.catalog_url !== "string" ||
        !/^https:\/\/www\.gutenberg\.org\/cache\/epub\/feeds\/pg_catalog\.csv$/u.test(row.catalog_url) ||
        !Array.isArray(row.language_codes) ||
        row.language_codes.some((x) => typeof x !== "string" || x.length > 20)) {
      throw new Error("Invalid/unsorted Gutenberg inventory: copy safely paused");
    }
    previous = row.gutenberg_id;
    const rights = row.rights_status;
    ready.push({
      id: row.gutenberg_id,
      title: row.title,
      authors: row.author_raw ?? "",
      languages: JSON.stringify(row.language_codes),
      url: row.catalog_url,
      type: row.source_type ?? "Text",
      issued: row.catalog_issued ?? "",
      fingerprint: row.catalog_sha256 ?? "",
      // Never infer public-domain status from publication age or a file URL.
      rights: rights === "verified" || rights === "hold" || rights === "rejected"
        ? rights : "unreviewed",
    });
  }
  return ready;
}

export function assertD1CatalogCapacity(
  estimatedUsedBytes: number,
  budgetBytes: number,
): void {
  if (!Number.isSafeInteger(estimatedUsedBytes) || estimatedUsedBytes < 0 ||
      !Number.isSafeInteger(budgetBytes) || budgetBytes < 0 ||
      estimatedUsedBytes + budgetBytes >= D1_CATALOG_STOP_BYTES) {
    throw new Error("D1 catalogue budget unverified or exceeds conservative 95% stop threshold");
  }
}

export async function stageGutenbergCatalogOnce(env: unknown): Promise<
  "not_configured" | "paused" | "complete" | "copied"
> {
  const binding = (env as { SEEPARAH_GUTENBERG_CATALOG?: D1DB } | null)
    ?.SEEPARAH_GUTENBERG_CATALOG;
  if (!binding || typeof binding.prepare !== "function" ||
      typeof binding.batch !== "function") return "not_configured";

  const row = await binding.prepare(
    "SELECT last_checked_id,paused,estimated_storage_bytes FROM gutenberg_catalog_pipeline_state WHERE id=1"
  ).first<ControlRow>();
  if (!row || !Number.isSafeInteger(row.last_checked_id) ||
      row.last_checked_id < 0 || (row.paused !== 0 && row.paused !== 1) ||
      !Number.isSafeInteger(row.estimated_storage_bytes) ||
      row.estimated_storage_bytes < 0) {
    throw new Error("D1 catalogue cursor invalid: stage paused");
  }
  if (row.paused === 1) return "paused";

  // D1 intentionally forbids file-size PRAGMA in binding/REST queries.
  // A persisted, over-estimated write budget is transactionally updated
  // with every batch and is bounded below the published Free size limit.
  assertD1CatalogCapacity(row.estimated_storage_bytes, 0);

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const db = supabaseAdmin as any;
  const { data, error } = await db.from(SOURCE_TABLE)
    .select("gutenberg_id,title,author_raw,language_codes,catalog_url,source_type,catalog_issued,catalog_sha256,rights_status")
    .gt("gutenberg_id", row.last_checked_id)
    .order("gutenberg_id", { ascending: true })
    .limit(D1_CATALOG_BATCH_SIZE);
  if (error || !Array.isArray(data)) {
    throw new Error("Supabase Gutenberg inventory unavailable; no D1 writes");
  }
  if (data.length === 0) {
    const done = await binding.batch([
      binding.prepare(`UPDATE gutenberg_catalog_pipeline_state
        SET paused=1, last_error='catalog_synchronized', updated_at=CURRENT_TIMESTAMP
        WHERE id=1 AND paused=0`),
    ]);
    if (!done.every((result) => result.success)) {
      throw new Error("D1 catalogue completion checkpoint failed");
    }
    return "complete";
  }

  const normalized = prepareD1CatalogBatch(data as SourceRow[]);
  const json = JSON.stringify(normalized);
  const reservedBytes = estimateD1BatchBytes(
    new TextEncoder().encode(json).byteLength, normalized.length);
  assertD1CatalogCapacity(row.estimated_storage_bytes, reservedBytes);
  const lastId = normalized[normalized.length - 1]!.id;
  // D1 batch() commits both statements atomically; never skip an item if
  // the corresponding metadata insert fails.
  const results = await binding.batch([
    binding.prepare(SQL_COPY).bind(json),
    binding.prepare(`UPDATE gutenberg_catalog_pipeline_state
      SET last_checked_id=?,estimated_storage_bytes=estimated_storage_bytes+?,
      updated_at=CURRENT_TIMESTAMP,last_error=NULL
      WHERE id=1 AND paused=0 AND last_checked_id<?`)
      .bind(lastId, reservedBytes, lastId),
  ]);
  if (!Array.isArray(results) || results.length !== 2 ||
      results.some((result) => result.success !== true)) {
    throw new Error("D1 catalogue batch failed; cursor remains unchanged");
  }
  console.log("[gutenberg-d1-stage] copied source catalogue to ID", lastId,
    "batch", normalized.length);
  return "copied";
}
