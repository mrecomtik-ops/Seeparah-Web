import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";
import { NEXT_SOURCE_SQL, QUEUE_SCHEMA, SEED_QUEUE } from "./gutenberg-d1-query-index.server";

describe("Gutenberg pending queue", () => {
  it("skips completed history, delayed retries and held or withdrawn editions", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        CREATE TABLE gutenberg_catalog_sources(gutenberg_id INTEGER PRIMARY KEY,title,authors,
          languages,source_type,source_catalog_url,rights_status,rights_evidence,
          original_publication_year,author_death_year);
        CREATE TABLE gutenberg_d1_import_attempts(gutenberg_id INTEGER PRIMARY KEY,
          attempt_count INTEGER,status TEXT,next_attempt_at TEXT);
        CREATE TABLE gutenberg_published_editions(gutenberg_id INTEGER PRIMARY KEY);
        WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<10006)
        INSERT INTO gutenberg_catalog_sources
          SELECT i,'Title','Author','["en"]','Text','url','verified',hex(zeroblob(32)),NULL,1860 FROM ids;
        INSERT INTO gutenberg_d1_import_attempts SELECT gutenberg_id,1,'published',NULL
          FROM gutenberg_catalog_sources WHERE gutenberg_id<=10000;
        INSERT INTO gutenberg_d1_import_attempts VALUES(10001,3,'hold',NULL),
          (10002,1,'retry',datetime('now','+1 hour'));
        INSERT INTO gutenberg_published_editions VALUES (10003);
        UPDATE gutenberg_catalog_sources SET rights_status='hold' WHERE gutenberg_id=10004;`);
      QUEUE_SCHEMA.forEach(sql => db.exec(sql));
      expect(db.prepare(SEED_QUEUE).run().changes).toBe(2);
      expect(db.prepare(SEED_QUEUE).run().changes).toBe(0);
      const plan = db.prepare("EXPLAIN QUERY PLAN " + NEXT_SOURCE_SQL).all().map(r => r["detail"]).join(" ");
      expect(plan).toContain("idx_gutenberg_pending_by_id");
      expect(plan).not.toMatch(/TEMP B-TREE|SCAN s\b/);
      const next = () => db.prepare(NEXT_SOURCE_SQL).get()?.["gutenberg_id"];
      expect(next()).toBe(10005);
      db.exec("UPDATE gutenberg_catalog_sources SET rights_status='hold' WHERE gutenberg_id=10005");
      expect(next()).toBe(10006);
      db.exec("UPDATE gutenberg_d1_import_attempts SET next_attempt_at=NULL WHERE gutenberg_id=10002");
      expect(next()).toBe(10002);
      db.exec("UPDATE gutenberg_d1_import_attempts SET status='published' WHERE gutenberg_id IN (10002,10006)");
      expect(next()).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
