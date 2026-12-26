/** The minute job must never walk the completed prefix of the catalogue.
 * Use the existing attempt ledger as a queue. Repair missing entries once
 * per UTC day (including the first run after upgrade), never reset holds
 * or retry delays. Fresh rights reviews enqueue in their own transaction.
 */
interface Statement {
  first<T>(): Promise<T | null>;
}
interface Database {
  prepare(sql: string): Statement;
  batch(items: Statement[]): Promise<Array<{ success: boolean }>>;
}

export const QUEUE_SCHEMA = [
  `CREATE INDEX IF NOT EXISTS idx_gutenberg_verified_candidate_by_id
   ON gutenberg_catalog_sources(gutenberg_id) WHERE rights_status='verified'`,
  `CREATE INDEX IF NOT EXISTS idx_gutenberg_pending_by_id
   ON gutenberg_d1_import_attempts(gutenberg_id) WHERE status IN ('queued','retry')`,
  `CREATE TABLE IF NOT EXISTS gutenberg_queue_maintenance (
     id INTEGER PRIMARY KEY CHECK(id=1), seeded_on TEXT NOT NULL)`,
];

export const SEED_QUEUE = `INSERT INTO gutenberg_d1_import_attempts
    (gutenberg_id,attempt_count,status)
  SELECT s.gutenberg_id,0,'queued'
  FROM gutenberg_catalog_sources AS s INDEXED BY idx_gutenberg_verified_candidate_by_id
  WHERE s.rights_status='verified'
    AND NOT EXISTS (SELECT 1 FROM gutenberg_d1_import_attempts a
      WHERE a.gutenberg_id=s.gutenberg_id)
    AND NOT EXISTS (SELECT 1 FROM gutenberg_published_editions e
      WHERE e.gutenberg_id=s.gutenberg_id)
  ON CONFLICT(gutenberg_id) DO NOTHING`;

export const NEXT_SOURCE_SQL = `
SELECT s.gutenberg_id,s.title,s.authors,s.languages,s.source_type,
  s.source_catalog_url,s.rights_status,s.rights_evidence,
  s.original_publication_year,s.author_death_year
FROM gutenberg_d1_import_attempts AS a INDEXED BY idx_gutenberg_pending_by_id
CROSS JOIN gutenberg_catalog_sources AS s ON s.gutenberg_id=a.gutenberg_id
WHERE a.status IN ('queued','retry') AND a.attempt_count<3
 AND (a.next_attempt_at IS NULL OR a.next_attempt_at<=CURRENT_TIMESTAMP)
 AND s.rights_status='verified'
 AND length(COALESCE(s.rights_evidence,''))>=40
 AND s.author_death_year BETWEEN 1400 AND 1900
 AND (s.original_publication_year IS NULL OR s.original_publication_year BETWEEN 1400 AND 1900)
 AND s.source_type='Text'
 AND NOT EXISTS(SELECT 1 FROM gutenberg_published_editions e
   WHERE e.gutenberg_id=a.gutenberg_id)
ORDER BY a.gutenberg_id LIMIT 1`;

export async function ensureGutenbergVerifiedCandidateIndex(env: unknown): Promise<void> {
  const db = (env as { SEEPARAH_GUTENBERG_CATALOG?: Database } | null)
    ?.SEEPARAH_GUTENBERG_CATALOG;
  if (!db) return;
  const schema = await db.batch(QUEUE_SCHEMA.map(sql => db.prepare(sql)));
  if (schema.length !== QUEUE_SCHEMA.length || schema.some(r => !r.success)) {
    throw new Error("Gutenberg queue schema unavailable");
  }
  const seeded = await db.prepare(
    "SELECT id FROM gutenberg_queue_maintenance WHERE id=1 AND seeded_on=date('now')"
  ).first<{id: number}>();
  if (seeded?.id === 1) return;
  const result = await db.batch([
    db.prepare(SEED_QUEUE),
    db.prepare(`INSERT INTO gutenberg_queue_maintenance (id,seeded_on) VALUES(1,date('now'))
      ON CONFLICT(id) DO UPDATE SET seeded_on=excluded.seeded_on`),
  ]);
  if (result.length !== 2 || result.some(r => !r.success)) {
    throw new Error("Gutenberg queue reconciliation failed");
  }
}
