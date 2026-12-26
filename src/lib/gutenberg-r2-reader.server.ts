import { readGutenbergSnapshot, freshSnapshot, snapshotPage } from "./gutenberg-snapshot.server";
/**
 * Public reader for separately VERIFIED Gutenberg editions held in private
 * R2 with publication metadata in Cloudflare D1.
 *
 * This does not publish anything. Only an independently approved D1 edition
 * with explicitly verified source rights and a SHA-256-matched R2 object can
 * become visible. Supabase read-only does not affect these public reads.
 */
import {
  archiveSha256, parseBookArchive,
  type PrivateArchiveBucket,
} from "@/lib/r2-book-archive.server";

interface D1Statement {
  bind(...values: Array<string | number>): D1Statement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[]; success: boolean }>;
}
interface D1Catalog {
  prepare(sql: string): D1Statement;
}
type Bindings = {
  SEEPARAH_GUTENBERG_CATALOG?: D1Catalog;
  SEEPARAH_BOOK_ARCHIVE?: PrivateArchiveBucket;
};
type PublishedD1Book = {
  gutenberg_id: number;
  title: string;
  authors: string;
  language: string;
  edition_version: number;
  rights_evidence: string | null;
  source_catalog_url: string;
  r2_object_key: string;
  raw_sha256: string;
  raw_byte_count: number;
  chunk_count: number;
  content_format: "json-v1";
};
export type PublicGutenbergBookPayload = {
  id: number;
  title: string;
  author: string;
  language: string;
  version: number;
  originalGutenbergUrl: string;
  rightsEvidence: string;
  chunks: Array<{ chunkIndex: number; text: string }>;
};

const R2_KEY = /^book-text\/v1\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/([^/]+)\/([1-9][0-9]*)\.json$/iu;
const MAX_EDITION_BYTES = 25 * 1024 * 1024;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": status === 200 ? "public, max-age=60" : "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export function positiveGutenbergId(text: string): number | null {
  if (!/^[1-9][0-9]{0,6}$/u.test(text)) return null;
  const id = Number(text);
  return Number.isSafeInteger(id) && id >= 1 ? id : null;
}

export function eligibleD1Publication(edition: PublishedD1Book): boolean {
  return Number.isSafeInteger(edition.gutenberg_id) &&
    edition.gutenberg_id > 0 && edition.gutenberg_id <= 9_999_999 &&
    typeof edition.title === "string" && edition.title.trim().length > 0 &&
    typeof edition.language === "string" && edition.language.length < 100 &&
    edition.content_format === "json-v1" &&
    typeof edition.rights_evidence === "string" &&
    edition.rights_evidence.trim().length >= 20 &&
    /^[a-f0-9]{64}$/iu.test(edition.raw_sha256) &&
    Number.isSafeInteger(edition.raw_byte_count) &&
    edition.raw_byte_count > 0 && edition.raw_byte_count <= MAX_EDITION_BYTES &&
    Number.isSafeInteger(edition.chunk_count) &&
    edition.chunk_count > 0 && edition.chunk_count <= 10_000 &&
    R2_KEY.test(edition.r2_object_key);
}

const BOOK_SQL = `SELECT
  e.gutenberg_id, s.title, s.authors, e.language, e.edition_version,
  e.rights_evidence, s.source_catalog_url, e.r2_object_key,
  e.raw_sha256, e.raw_byte_count, e.chunk_count, e.content_format
FROM gutenberg_published_editions e
JOIN gutenberg_catalog_sources s ON s.gutenberg_id=e.gutenberg_id
WHERE e.gutenberg_id=? AND e.publication_status='published'
  AND e.rights_status='verified' AND s.rights_status='verified'
  AND e.content_verified_at IS NOT NULL AND e.published_at IS NOT NULL
  AND e.rights_evidence IS NOT NULL
ORDER BY e.edition_version DESC LIMIT 1`;

export async function serveVerifiedGutenbergBook(
  request: Request, env: unknown, idText: string,
): Promise<Response> {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const id = positiveGutenbergId(idText);
  if (id === null) return json({ error: "Invalid Gutenberg identifier" }, 400);
  const vars = env as Bindings | null;
  const db = vars?.SEEPARAH_GUTENBERG_CATALOG;
  const bucket = vars?.SEEPARAH_BOOK_ARCHIVE;
  if (!db || !bucket) return json({ error: "Reading service unavailable" }, 503);

  try {
    const row = await db.prepare(BOOK_SQL).bind(id).first<PublishedD1Book>();
    if (!row) return json({ error: "This edition has not been published" }, 404);
    if (!eligibleD1Publication(row)) return json({ error: "Edition review incomplete" }, 503);
    const match = R2_KEY.exec(row.r2_object_key);
    if (!match) return json({ error: "Invalid source archive" }, 503);
    const bookId = match[1]!;
    const language = decodeURIComponent(match[2]!);
    const version = Number(match[3]);
    if (language !== row.language || version !== row.edition_version) {
      return json({ error: "Edition archive identity mismatch" }, 503);
    }
    const object = await bucket.get(row.r2_object_key);
    if (!object) return json({ error: "Verified source temporarily unavailable" }, 503);
    const raw = await object.text();
    if (new TextEncoder().encode(raw).byteLength !== row.raw_byte_count ||
      await archiveSha256(raw) !== row.raw_sha256) {
      return json({ error: "Edition integrity check failed" }, 503);
    }
    const archive = parseBookArchive(JSON.parse(raw), {
      bookId, language, sourceVersion: version,
    });
    if (archive.chunks.length !== row.chunk_count ||
      archive.chunks.some((chunk, index) => chunk.chunk_index !== index)) {
      return json({ error: "Edition structure is incomplete" }, 503);
    }
    const payload: PublicGutenbergBookPayload = {
      id,
      title: row.title,
      author: row.authors || "Author not listed",
      language: row.language,
      version: row.edition_version,
      originalGutenbergUrl: "https://www.gutenberg.org/ebooks/" + id,
      rightsEvidence: row.rights_evidence!,
      chunks: archive.chunks.map(chunk => ({
        chunkIndex: chunk.chunk_index, text: chunk.content,
      })),
    };
    return json(payload);
  } catch (error) {
    console.error("[gutenberg-d1-reader] verified edition unavailable",
      error instanceof Error ? error.message : "unknown");
    return json({ error: "Verified source is temporarily unavailable" }, 503);
  }
}

export async function listD1HostedIds(
  ids: number[], env: unknown,
): Promise<Set<number>> {
  const db = (env as Bindings | null)?.SEEPARAH_GUTENBERG_CATALOG;
  if (!db || ids.length === 0) return new Set();
  const validated = ids.filter(id => Number.isSafeInteger(id) && id > 0).slice(0, 32);
  if (!validated.length) return new Set();
  const placeholders = validated.map(() => "?").join(",");
  const sql = `SELECT DISTINCT e.gutenberg_id AS id
    FROM gutenberg_published_editions e
    JOIN gutenberg_catalog_sources s USING(gutenberg_id)
    WHERE e.gutenberg_id IN (${placeholders})
      AND e.publication_status='published'
      AND e.rights_status='verified' AND s.rights_status='verified'
      AND e.r2_object_key IS NOT NULL AND e.raw_sha256 IS NOT NULL
      AND e.content_verified_at IS NOT NULL AND e.published_at IS NOT NULL`;
  const found = await db.prepare(sql).bind(...validated).all<{ id: number }>();
  if (!found.success) throw new Error("D1 hosted edition availability query failed");
  return new Set(found.results.map(x => x.id));
}

export async function serveD1PublishedCount(env: unknown): Promise<Response> {
  const db = (env as Bindings | null)?.SEEPARAH_GUTENBERG_CATALOG;
  if (!db) return json({ error: "D1 catalogue unavailable" }, 503);
  try {
    const result = await db.prepare(`SELECT published_count AS total
      FROM gutenberg_catalog_pipeline_state WHERE id=1`)
      .first<{ total: number }>();
    if (!result || !Number.isSafeInteger(result.total)) throw new Error("Invalid count");
    return json({ publishedGutenbergEditions: result.total });
  } catch {
    const copy = await readGutenbergSnapshot(env);
    if (copy) return json({publishedGutenbergEditions:copy.rows.length, snapshotAt:new Date(copy.at).toISOString()});
    return json({ error: "Published Gutenberg count unavailable" }, 503);
  }
}

/** Compact public library feed of genuine, rights-approved R2/D1 editions.
 * An unpublished catalogue row never appears in this feed. All reader links
 * still pass the full immutable SHA-256 check when opened.
 */
export async function serveD1PublishedRecent(env: unknown): Promise<Response> {
  const db=(env as Bindings|null)?.SEEPARAH_GUTENBERG_CATALOG;
  if(!db) return json({error:"Gutenberg edition feed unavailable"},503);
  const copy = await readGutenbergSnapshot(env);
  const recentFromCopy = () => {
    if (!copy) return json({error:"Verified Gutenberg books temporarily unavailable"},503);
    const {total,items,snapshotAt} = snapshotPage(copy, {page:1,search:"",language:null,sort:"recent"},12);
    return json({total,items,snapshotAt});
  };
  if (copy && freshSnapshot(copy)) return recentFromCopy();
  try {
    const qualified=`FROM gutenberg_published_editions e
      JOIN gutenberg_catalog_sources s USING(gutenberg_id)
      WHERE e.publication_status='published'
        AND e.rights_status='verified' AND s.rights_status='verified'
        AND e.content_verified_at IS NOT NULL
        AND e.published_at IS NOT NULL
        AND e.r2_object_key IS NOT NULL AND e.raw_sha256 IS NOT NULL
        AND length(e.raw_sha256)=64`;
    // Publisher updates this value in the same transaction that exposes an
    // edition, keeping the common library count to one D1 row read.
    const total=await db.prepare(`SELECT published_count AS total
      FROM gutenberg_catalog_pipeline_state WHERE id=1`)
      .first<{total:number}>();
    if(!total || !Number.isSafeInteger(total.total)||total.total<0)
      throw new Error("D1 published edition count unavailable");
    const recent=await db.prepare(`SELECT
        e.gutenberg_id AS id,s.title,s.authors AS author,
        e.language,MAX(e.published_at) AS publishedAt
      ${qualified}
      GROUP BY e.gutenberg_id
      ORDER BY publishedAt DESC,e.gutenberg_id DESC
      LIMIT 12`).all<{id:number;title:string;author:string;language:string;publishedAt:string}>();
    if(!recent.success)throw new Error("D1 latest edition query failed");
    return json({total:total.total,items:recent.results});
  } catch(error) {
    console.error("[gutenberg-d1-library] latest verified editions unavailable",
      error instanceof Error?error.message:"unknown");
    return recentFromCopy();
  }
}
