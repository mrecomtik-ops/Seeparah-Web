/**
 * Apply the sparse Gutenberg ingestion index once per Worker isolate.
 * The verified-source importer used to inspect the 78k source catalogue on
 * every minute-long cron invocation, exhausting D1 Free's 5M daily row reads.
 * A PARTIAL index contains only reviewed/verified source identities, avoiding
 * a 78k-entry write-heavy full index while preserving all rights predicates.
 *
 * D1 Free rejects even schema reads after the daily limit is hit. Retrying
 * idempotent CREATE INDEX IF NOT EXISTS at the next healthy cron invocation
 * automatically recovers following its 00:00 UTC quota reset.
 */
interface D1SchemaStatement {
  run(): Promise<{success:boolean}>;
}
interface D1SchemaDatabase {
  prepare(sql:string): D1SchemaStatement;
}
let verifiedIndexReady = false;

export async function ensureGutenbergVerifiedCandidateIndex(env:unknown):Promise<void> {
  if(verifiedIndexReady)return;
  const db=(env as {SEEPARAH_GUTENBERG_CATALOG?:D1SchemaDatabase}|null)
    ?.SEEPARAH_GUTENBERG_CATALOG;
  if(!db)return;
  const result=await db.prepare(`CREATE INDEX IF NOT EXISTS
    idx_gutenberg_verified_candidate_by_id
    ON gutenberg_catalog_sources(gutenberg_id)
    WHERE rights_status='verified'`).run();
  if(!result.success)throw new Error("Gutenberg verified-source index unavailable");
  verifiedIndexReady=true;
}
