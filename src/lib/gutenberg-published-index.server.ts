import { readGutenbergSnapshot, freshSnapshot, snapshotPage } from "./gutenberg-snapshot.server";
/**
 * Independent publicly browsable Seeparah Gutenberg publication index.
 * Only D1 published, rights-reviewed, checksum-backed archive records are
 * visible. The 78k Gutenberg catalogue-only entries are never returned.
 *
 * This endpoint does not read or mutate the over-quota Supabase database.
 * Book content is still checked against private R2 SHA-256 upon reading.
 */
type Statement = {
  bind(...values: Array<string | number>): Statement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[]; success: boolean }>;
};
type Database = { prepare(sql: string): Statement };
type Env = { SEEPARAH_GUTENBERG_CATALOG?: Database };

export const GUTENBERG_PUBLISHED_PAGE_SIZE = 24;

export type PublishedQuery = {
  page: number;
  search: string;
  language: string | null;
  sort: "recent" | "title" | "author";
};

export type GutenbergPublishedRow = {
  id: number;
  title: string;
  author: string;
  language: string;
  publishedAt: string;
};

export function parsePublishedQuery(url: URL): PublishedQuery {
  const rawPage = url.searchParams.get("page") ?? "1";
  const search = (url.searchParams.get("q") ?? "").trim().replace(/\s+/gu, " ");
  const lang = (url.searchParams.get("lang") ?? "").trim();
  const sort = url.searchParams.get("sort") ?? "recent";
  if (!/^[1-9][0-9]{0,3}$/u.test(rawPage) || Number(rawPage) > 4000 ||
      search.length > 80 || /[\u0000-\u001f\u007f]/u.test(search) ||
      (lang !== "" && !/^[\p{L} -]{2,40}$/u.test(lang)) ||
      !["recent", "title", "author"].includes(sort)) {
    throw new Error("Invalid published Gutenberg search parameters");
  }
  return {
    page: Number(rawPage),
    search,
    language: lang || null,
    sort: sort as PublishedQuery["sort"],
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": status === 200 ? "public, max-age=30" : "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

const INDEX_FROM = [
  "FROM gutenberg_published_editions e",
  "JOIN gutenberg_catalog_sources s ON s.gutenberg_id=e.gutenberg_id",
  "WHERE e.publication_status='published'",
  "AND e.rights_status='verified' AND s.rights_status='verified'",
  "AND e.content_verified_at IS NOT NULL AND e.published_at IS NOT NULL",
  "AND e.r2_object_key IS NOT NULL AND e.raw_sha256 IS NOT NULL",
  "AND length(e.raw_sha256)=64 AND e.raw_byte_count>0 AND e.chunk_count>0",
  "AND e.content_format='json-v1'",
].join(" ");

export function publishedIndexSql(params: PublishedQuery): {
  count: string;
  list: string;
  binds: Array<string | number>;
} {
  const constraints = [];
  const binds: Array<string | number> = [];
  if (params.search) {
    // The search is bound as a literal substring: no wildcard expansion,
    // SQL syntax injection or unsafe PostgREST text interpolations.
    constraints.push(
      "AND (instr(lower(replace(replace(s.title,char(13),' '),char(10),' ')), lower(?))>0",
      "OR instr(lower(s.authors),lower(?))>0)"
    );
    binds.push(params.search, params.search);
  }
  if (params.language) {
    constraints.push("AND e.language = ?");
    binds.push(params.language);
  }
  const where = INDEX_FROM + " " + constraints.join(" ");
  const order = params.sort === "title"
    ? "s.title COLLATE NOCASE ASC,e.gutenberg_id ASC"
    : params.sort === "author"
      ? "s.authors COLLATE NOCASE ASC,e.gutenberg_id ASC"
      : "publishedAt DESC,e.gutenberg_id DESC";
  return {
    // The default/unfiltered library count is maintained atomically by the
    // publisher transaction. Avoid scanning every published edition for every
    // visiting reader; filtered counts still apply their full publication gate.
    count: params.search || params.language
      ? "SELECT COUNT(DISTINCT e.gutenberg_id) AS total " + where
      : "SELECT published_count AS total FROM gutenberg_catalog_pipeline_state WHERE id=1",
    list: [
      "SELECT e.gutenberg_id AS id,s.title,s.authors AS author,e.language,",
      "MAX(e.published_at) AS publishedAt",
      where,
      "GROUP BY e.gutenberg_id",
      "ORDER BY " + order,
      "LIMIT ? OFFSET ?"
    ].join(" "),
    binds,
  };
}

export async function servePublishedGutenbergIndex(
  request: Request,
  env: unknown,
): Promise<Response> {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  let params: PublishedQuery;
  try {
    params = parsePublishedQuery(new URL(request.url));
  } catch {
    return json({ error: "Invalid published-books search" }, 400);
  }
  const db = (env as Env | null)?.SEEPARAH_GUTENBERG_CATALOG;
  if (!db) return json({ error: "Published Gutenberg library unavailable" }, 503);
  const snapshot = await readGutenbergSnapshot(env);
  if (snapshot && freshSnapshot(snapshot)) {
    return json(snapshotPage(snapshot, params, GUTENBERG_PUBLISHED_PAGE_SIZE));
  }
  try {
    const sql = publishedIndexSql(params);
    const count = await db.prepare(sql.count).bind(...sql.binds)
      .first<{ total: number }>();
    if (!count || !Number.isSafeInteger(count.total) || count.total < 0) {
      throw new Error("D1 publication count invalid");
    }
    const matches = await db.prepare(sql.list)
      .bind(...sql.binds,GUTENBERG_PUBLISHED_PAGE_SIZE,
        (params.page-1)*GUTENBERG_PUBLISHED_PAGE_SIZE)
      .all<GutenbergPublishedRow>();
    if (!matches.success || !Array.isArray(matches.results)) {
      throw new Error("D1 published-book list failed");
    }
    return json({
      page: params.page,
      pageSize: GUTENBERG_PUBLISHED_PAGE_SIZE,
      total: count.total,
      hasMore: params.page*GUTENBERG_PUBLISHED_PAGE_SIZE<count.total,
      items: matches.results,
    });
  } catch (error) {
    console.error("[gutenberg-published-index] unavailable",
      error instanceof Error ? error.message : "unknown");
    if (snapshot) return json(snapshotPage(snapshot, params, GUTENBERG_PUBLISHED_PAGE_SIZE));
    return json({ error: "Published Gutenberg library temporarily unavailable" }, 503);
  }
}
