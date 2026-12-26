import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { readGutenbergSnapshot, refreshGutenbergSnapshot, SNAPSHOT_SQL } from "./gutenberg-snapshot.server";
import { servePublishedGutenbergIndex } from "./gutenberg-published-index.server";
import { serveD1PublishedCount, serveD1PublishedRecent, serveVerifiedGutenbergBook } from "./gutenberg-r2-reader.server";

it("preserves a complete searchable public index through a D1 outage without granting reader access", async () => {
  const db = new DatabaseSync(":memory:");
  let saved = "", reads = 0;
  let offline = false;
  const env = {
    SEEPARAH_BOOK_ARCHIVE: {
      async get() { return saved ? {text: async () => saved} : null; },
      async list() { return {objects: [], truncated:false}; },
      async put(_key:string, value:string) { saved = value; return {}; },
    },
    SEEPARAH_GUTENBERG_CATALOG: {
      prepare(sql:string) {
        reads++;
        if (offline) throw new Error("D1 daily row read limit");
        return {bind: (id:number) => ({ first: async () => db.prepare(sql).get(id) })};
      },
    },
  };
  try {
    db.exec(`
      CREATE TABLE gutenberg_catalog_sources(gutenberg_id INTEGER PRIMARY KEY,title,authors,rights_status);
      CREATE TABLE gutenberg_published_editions(gutenberg_id,language,publication_status,rights_status,
        content_verified_at,published_at,rights_evidence,r2_object_key,raw_sha256,raw_byte_count,chunk_count,
        content_format, PRIMARY KEY(gutenberg_id,language));
      WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<506)
        INSERT INTO gutenberg_catalog_sources SELECT i,'Story '||i,'Writer','verified' FROM ids;
      INSERT INTO gutenberg_published_editions SELECT gutenberg_id,'English','published','verified',
        '2026-12-01','2026-12-02','Private evidence should never leak','secret_path',
        hex(zeroblob(32)),50,1,'json-v1' FROM gutenberg_catalog_sources;
      UPDATE gutenberg_catalog_sources SET rights_status='hold' WHERE gutenberg_id=506;
      UPDATE gutenberg_published_editions SET publication_status='withdrawn' WHERE gutenberg_id=505;
      UPDATE gutenberg_published_editions SET raw_sha256=NULL WHERE gutenberg_id=504;
      UPDATE gutenberg_published_editions SET content_verified_at=NULL WHERE gutenberg_id=503;
      UPDATE gutenberg_published_editions SET rights_status='hold' WHERE gutenberg_id=502;
    `);
    const plan = db.prepare("EXPLAIN QUERY PLAN "+SNAPSHOT_SQL).all(500).map(x => x["detail"]).join(" ");
    expect(plan).toContain("SEARCH e");
    await refreshGutenbergSnapshot(env);
    expect(reads).toBe(2);
    expect(saved).not.toMatch(/secret_path|Private evidence/);
    const original = saved;
    offline = true;
    await expect(refreshGutenbergSnapshot(env)).rejects.toThrow();
    expect(saved).toBe(original);
    reads = 0;
    const url = "https://seeparah.com/api/gutenberg/published-books.json";
    const page = await servePublishedGutenbergIndex(new Request(url+"?page=2"), env);
    expect(await page.json()).toMatchObject({total:501,page:2,hasMore:true});
    const search = await servePublishedGutenbergIndex(new Request(url+"?q=STORY+501&sort=author"),env);
    expect(await search.json()).toMatchObject({total:1,items:[{id:501}]});
    expect(reads).toBe(0);
    saved = JSON.stringify({...JSON.parse(saved), at:Date.now()-3600000});
    expect((await servePublishedGutenbergIndex(new Request(url),env)).status).toBe(200);
    expect(await (await serveD1PublishedCount(env)).json()).toMatchObject({publishedGutenbergEditions:501});
    expect(await (await serveD1PublishedRecent(env)).json()).toMatchObject({total:501});
    expect((await serveVerifiedGutenbergBook(new Request(url),env,"501")).status).toBe(503);
    saved = JSON.stringify({...JSON.parse(saved),at:Date.now()-25*3600000});
    expect(await readGutenbergSnapshot(env)).toBeNull();
    saved = "{";
    expect(await readGutenbergSnapshot(env)).toBeNull();
  } finally { db.close(); }
});
