import type { PrivateArchiveBucket } from "./r2-book-archive.server";
import { assertBucketHasCapacity } from "./r2-storage-quota.server";
import type { PublishedQuery, GutenbergPublishedRow } from "./gutenberg-published-index.server";

type SnapshotDB = {
  prepare(sql: string): {
    bind(id: number): { first<T>(): Promise<T | null> };
  };
};
type Env = { SEEPARAH_GUTENBERG_CATALOG?: SnapshotDB; SEEPARAH_BOOK_ARCHIVE?: PrivateArchiveBucket };
type Part = { high: number | null; n: number; payload: string };
type Row = [number, string, string, string, string];
type Snapshot = { at: number; rows: Row[] };
const KEY = "catalogue/public-gutenberg-v1.json";
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_AGE = 24 * 3600_000;

// Only public bibliographic fields. Never use this to authorize manuscript
// access. The reader checks current D1 approval and R2 integrity on every open.
export const SNAPSHOT_SQL = `
SELECT MAX(id) AS high, COUNT(*) AS n,
  json_group_array(json_array(id,title,author,language,publishedAt)) AS payload
FROM (
  SELECT e.gutenberg_id AS id,s.title,s.authors AS author,e.language,
    MAX(e.published_at) AS publishedAt
  FROM gutenberg_published_editions e
  CROSS JOIN gutenberg_catalog_sources s ON s.gutenberg_id=e.gutenberg_id
  WHERE e.gutenberg_id>? AND e.publication_status='published'
    AND e.rights_status='verified' AND s.rights_status='verified'
    AND e.content_verified_at IS NOT NULL AND e.published_at IS NOT NULL
    AND length(trim(e.rights_evidence))>=20 AND e.r2_object_key IS NOT NULL
    AND length(e.raw_sha256)=64 AND e.raw_byte_count>0 AND e.chunk_count>0
    AND e.content_format='json-v1'
  GROUP BY e.gutenberg_id ORDER BY e.gutenberg_id LIMIT 500
)`;

// Build out of band, using keyset pagination. Replace one object only after
// reaching the end. An interrupted refresh leaves the last good copy intact.
export async function refreshGutenbergSnapshot(env: unknown): Promise<void> {
  const bindings = env as Env | null;
  const db = bindings?.SEEPARAH_GUTENBERG_CATALOG;
  const bucket = bindings?.SEEPARAH_BOOK_ARCHIVE;
  if (!db || !bucket) return;
  const parts: string[] = [];
  let cursor = 0, count = 0, length = 0;
  for (let i = 0; i < 24; i++) {
    const part = await db.prepare(SNAPSHOT_SQL).bind(cursor).first<Part>();
    if (!part || !Number.isSafeInteger(part.n) || part.n < 0 || part.n > 500 ||
        !part.payload.startsWith("[") || !part.payload.endsWith("]")) {
      throw new Error("Invalid Gutenberg snapshot page");
    }
    if (part.n) {
      if (!part.high || part.high <= cursor) throw new Error("Invalid snapshot cursor");
      cursor = part.high;
      count += part.n;
      length += part.payload.length;
      if (length > MAX_BYTES) throw new Error("Gutenberg snapshot exceeds size budget");
      parts.push(part.payload.slice(1,-1));
    }
    if (part.n < 500) {
      if (!count) throw new Error("Refusing empty Gutenberg snapshot");
      const body = `{"at":${Date.now()},"count":${count},"rows":[${parts.join(",")}]}`;
      const bytes = new TextEncoder().encode(body).length;
      if (bytes > MAX_BYTES) throw new Error("Gutenberg snapshot too large");
      await assertBucketHasCapacity(bucket, bytes);
      const saved = await bucket.put(KEY, body, { httpMetadata: {contentType:"application/json"} });
      if (!saved) throw new Error("Gutenberg snapshot write failed");
      console.log("[gutenberg-snapshot] published catalogue refreshed", count);
      return;
    }
  }
  throw new Error("Gutenberg snapshot page budget exhausted");
}

export async function readGutenbergSnapshot(env: unknown): Promise<Snapshot | null> {
  const bucket = (env as Env | null)?.SEEPARAH_BOOK_ARCHIVE;
  if (!bucket) return null;
  try {
    const object = await bucket.get(KEY);
    if (!object || ("size" in object && Number(object.size) > MAX_BYTES)) return null;
    const raw = await object.text();
    if (raw.length > MAX_BYTES) return null;
    const data = JSON.parse(raw) as Snapshot & { count: number };
    const age = Date.now() - data.at;
    if (!Number.isSafeInteger(data.at) || age < 0 || age > MAX_AGE ||
        !Array.isArray(data.rows) || !data.rows.length || data.rows.length !== data.count ||
        data.rows.some(r => !Array.isArray(r) || r.length !== 5 || !Number.isSafeInteger(r[0]) ||
          r[0] <= 0 || typeof r[1] !== "string" || typeof r[2] !== "string" ||
          typeof r[3] !== "string" || typeof r[4] !== "string")) return null;
    return data;
  } catch {
    console.warn("[gutenberg-snapshot] unavailable, trying live catalogue");
    return null;
  }
}

export function snapshotPage(data: Snapshot, params: PublishedQuery, pageSize: number) {
  const search = params.search.toLowerCase();
  const rows = data.rows.filter(r =>
    (!params.language || r[3] === params.language) &&
    (!search || r[1].replace(/[\r\n]/gu," ").toLowerCase().includes(search) ||
      r[2].toLowerCase().includes(search)));
  const col = params.sort === "author" ? 2 : 1;
  rows.sort((a,b) => {
    if (params.sort === "recent") return a[4] === b[4] ? b[0]-a[0] : a[4] < b[4] ? 1 : -1;
    const left = a[col].toLowerCase(), right = b[col].toLowerCase();
    return left === right ? a[0]-b[0] : left < right ? -1 : 1;
  });
  const start = (params.page-1)*pageSize;
  const items = rows.slice(start,start+pageSize).map<GutenbergPublishedRow>(
    ([id,title,author,language,publishedAt]) => ({id,title,author,language,publishedAt}));
  return { page: params.page, pageSize, total: rows.length, hasMore: start+pageSize<rows.length,
    items, snapshotAt: new Date(data.at).toISOString() };
}

export function freshSnapshot(data: Snapshot): boolean {
  return Date.now() - data.at < 45 * 60_000;
}
