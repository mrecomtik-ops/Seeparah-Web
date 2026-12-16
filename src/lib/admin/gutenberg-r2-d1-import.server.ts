/**
 * Cloudflare Free D1+R2 Gutenberg ingestion.
 *
 * Only pre-reviewed official Gutenberg source IDs with explicit, persisted
 * rights evidence in D1 are eligible. The catalogue's 78k unreviewed records
 * are NEVER auto-approved or counted as published. The original bytes and
 * reader-edition chunks are both SHA-256 verified in private R2 before D1
 * receives an atomic published record; Supabase is read-only throughout.
 */
import {
  archiveSha256, writeVerifiedBookArchive, bookArchiveKey,
  type ArchivedChunk, type PrivateArchiveBucket,
} from "@/lib/r2-book-archive.server";
import { assertBucketHasCapacity } from "@/lib/r2-storage-quota.server";
import {
  extractGutenbergBody, getGutenbergAsset,
} from "@/lib/admin/gutenberg-fast-import.server";

// A short-lived D1 lease replaces the permanent R2 object lock. A crashed
// Worker must never leave the publisher blocked forever.
export class ArchiveWriterBusyError extends Error {
  constructor() { super("Gutenberg publisher lease is held by another invocation"); }
}
const MAX_SOURCE_BYTES = 1_500_000;
const MAX_CHUNKS = 450;
const PAGE_CHARS = 3600;

export type EligibleD1Source = {
  gutenberg_id: number;
  title: string;
  authors: string;
  languages: string;
  source_type: string;
  source_catalog_url: string;
  rights_status: string;
  rights_evidence: string;
  original_publication_year: number | null;
  author_death_year: number | null;
};

interface D1Statement {
  bind(...values: (string | number | null)[]): D1Statement;
  first<T = unknown>(): Promise<T | null>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}
interface D1Database {
  prepare(sql: string): D1Statement;
  batch(items: D1Statement[]): Promise<Array<{
    success: boolean;
    meta?: { changes?: number };
  }>>;
}
type Env = {
  SEEPARAH_GUTENBERG_CATALOG?: D1Database;
  SEEPARAH_BOOK_ARCHIVE?: PrivateArchiveBucket;
};

const NEXT_SOURCE_SQL = `
SELECT s.gutenberg_id,s.title,s.authors,s.languages,s.source_type,
  s.source_catalog_url,s.rights_status,s.rights_evidence,
  s.original_publication_year,s.author_death_year
FROM gutenberg_catalog_sources s
LEFT JOIN gutenberg_d1_import_attempts a ON a.gutenberg_id=s.gutenberg_id
WHERE s.rights_status='verified'
 AND length(COALESCE(s.rights_evidence,''))>=40
 AND s.author_death_year BETWEEN 1400 AND 1900
 AND (s.original_publication_year IS NULL OR s.original_publication_year BETWEEN 1400 AND 1900)
 AND s.source_type='Text'
 AND (a.gutenberg_id IS NULL OR
       (a.attempt_count<3 AND a.status IN ('queued','retry') AND
        (a.next_attempt_at IS NULL OR a.next_attempt_at<=CURRENT_TIMESTAMP)))
 AND NOT EXISTS(
   SELECT 1 FROM gutenberg_published_editions e
   WHERE e.gutenberg_id=s.gutenberg_id
     AND e.publication_status IN ('staged','approved','published')
 )
ORDER BY s.gutenberg_id LIMIT 1`;

export function validateD1SourceCandidate(row: EligibleD1Source): void {
  if (!Number.isSafeInteger(row.gutenberg_id) || row.gutenberg_id<1 ||
      row.gutenberg_id>9_999_999 || !row.title?.trim() ||
      !row.authors?.trim() || !row.rights_evidence ||
      row.rights_evidence.length<40 || row.rights_status!=="verified" ||
      row.source_type!=="Text" ||
      row.source_catalog_url!=="https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv" ||
      !Number.isInteger(row.author_death_year) ||
      Number(row.author_death_year)<1400 ||
      Number(row.author_death_year)>1900 ||
      (row.original_publication_year!==null &&
        (!Number.isInteger(row.original_publication_year) ||
         Number(row.original_publication_year)<1400 ||
         Number(row.original_publication_year)>1900)) ||
      row.languages!=='["en"]') {
    throw new Error("Gutenberg D1 source not eligible for automated publication");
  }
}

export function sliceGutenbergExactText(body: string): ArchivedChunk[] {
  if (typeof body!=="string" || body.length<180 || 
      new TextEncoder().encode(body).byteLength>MAX_SOURCE_BYTES) {
    throw new Error("Gutenberg text missing or oversized for bounded import");
  }
  const chunks: ArchivedChunk[]=[];
  // Content is never normalized, dropped, re-spaced, or invented.
  // Each page is an exact consecutive UTF-16 slice of the source body.
  for(let i=0;i<body.length;){
    let end=Math.min(i+PAGE_CHARS,body.length);
    // Never split a UTF-16 surrogate pair across reader pages. The
    // concatenated source stays byte-for-byte identical in UTF-8.
    if(end<body.length){
      const before=body.charCodeAt(end-1);
      const after=body.charCodeAt(end);
      if(before>=0xD800&&before<=0xDBFF&&after>=0xDC00&&after<=0xDFFF)
        end--;
    }
    if(end<=i)throw new Error("Could not create a lossless Unicode page");
    chunks.push({chunk_index:chunks.length,content:body.slice(i,end)});
    if(chunks.length>MAX_CHUNKS)throw new Error("Gutenberg book exceeds bounded chunk limit");
    i=end;
  }
  if(chunks.map(c=>c.content).join("")!==body){
    throw new Error("Gutenberg lossless chunk reconstruction failed");
  }
  return chunks;
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  // DOM SubtleCrypto expects an ArrayBuffer, not a possibly shared view.
  const exact=new ArrayBuffer(bytes.byteLength);
  new Uint8Array(exact).set(bytes);
  const digest=await crypto.subtle.digest("SHA-256",exact);
  return Array.from(new Uint8Array(digest)).map(b=>b.toString(16).padStart(2,"0")).join("");
}

async function deterministicBookUuid(id: number): Promise<string> {
  const hex=await archiveSha256("Seeparah independent Gutenberg D1 edition: "+id);
  return hex.slice(0,8)+"-"+hex.slice(8,12)+"-5"+hex.slice(13,16)+"-8"+
    hex.slice(17,20)+"-"+hex.slice(20,32);
}

async function withArchiveLock<T>(
  db: D1Database, bucket: PrivateArchiveBucket, fn: () => Promise<T>,
): Promise<T> {
  const owner = crypto.randomUUID();
  // SQLite's conditional upsert is atomic: only one invocation owns this
  // 15-minute lease. An interrupted Worker is automatically recoverable.
  const acquired = await db.prepare(`INSERT INTO gutenberg_publisher_lease
    (id,owner,expires_at,acquired_at)
    VALUES (1,?,datetime('now','+15 minutes'),CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,
      expires_at=excluded.expires_at,acquired_at=excluded.acquired_at
    WHERE gutenberg_publisher_lease.expires_at < CURRENT_TIMESTAMP`)
    .bind(owner).run();
  if (!acquired.success) throw new Error("D1 publisher lease acquisition failed");
  if (acquired.meta?.changes !== 1) throw new ArchiveWriterBusyError();
  try {
    await assertBucketHasCapacity(bucket,64);
    return await fn();
  } finally {
    // Owner-match prevents an expired invocation from releasing its successor.
    // A failed release cannot block future publication past the lease expiry.
    try {
      const released=await db.prepare(`DELETE FROM gutenberg_publisher_lease
        WHERE id=1 AND owner=?`).bind(owner).run();
      if(!released.success)console.error("[gutenberg-d1-import] lease release failed");
    }catch(error){
      console.error("[gutenberg-d1-import] lease release deferred to expiry",
        error instanceof Error?error.message:"unknown");
    }
  }
}

async function saveExactOriginal(
  bucket: PrivateArchiveBucket, gutenbergId: number, text: string,
  hash: string,
): Promise<string> {
  const key=`gutenberg-sources/d1/${gutenbergId}/pg${gutenbergId}-${hash.slice(0,12)}.txt`;
  const prior=await bucket.get(key);
  if(prior){
    if(await archiveSha256(await prior.text())!==hash){
      throw new Error("Previously archived source differs from current original");
    }
  }else{
    await assertBucketHasCapacity(bucket,new TextEncoder().encode(text).byteLength);
    const result=await bucket.put(key,text,{
      httpMetadata:{contentType:"text/plain; charset=utf-8"},
      customMetadata:{sha256:hash},
      onlyIf:{etagDoesNotMatch:"*"},
    });
    if(!result)throw new Error("Original source appeared concurrently; retry");
  }
  const actual=await bucket.get(key);
  if(!actual || await archiveSha256(await actual.text())!==hash){
    throw new Error("Original Gutenberg source R2 readback checksum failed");
  }
  return key;
}

async function markImportFailure(
  db:D1Database,id:number,error:unknown,
):Promise<void>{
  const message=(error instanceof Error?error.message:String(error)).slice(0,200);
  const r=await db.prepare(`INSERT INTO gutenberg_d1_import_attempts
    (gutenberg_id,attempt_count,status,last_error,last_attempt_at,next_attempt_at)
    VALUES (?,1,'retry',?,CURRENT_TIMESTAMP,datetime('now','+15 minutes'))
    ON CONFLICT(gutenberg_id) DO UPDATE SET
      attempt_count=attempt_count+1,
      status=CASE WHEN attempt_count>=2 THEN 'hold' ELSE 'retry' END,
      last_error=excluded.last_error,
      last_attempt_at=CURRENT_TIMESTAMP,
      next_attempt_at=CASE WHEN attempt_count>=2 THEN NULL
        ELSE datetime('now','+15 minutes') END`)
      .bind(id,message).run();
  if(!r.success)throw new Error("D1 import failure checkpoint not committed");
}

/** Processes at most one explicitly rights-verified source per cron tick.
 * No published row is written until original and reader payload are verified.
 */
export async function importOneVerifiedGutenbergToR2D1(
  env: unknown,
):Promise<"not_configured"|"idle"|"published"|"skipped_existing">{
  const bindings=env as Env|null;
  const db=bindings?.SEEPARAH_GUTENBERG_CATALOG;
  const bucket=bindings?.SEEPARAH_BOOK_ARCHIVE;
  if(!db||!bucket)return "not_configured";
  const candidate=await db.prepare(NEXT_SOURCE_SQL).first<EligibleD1Source>();
  if(!candidate)return "idle";
  const id=candidate.gutenberg_id;
  try{
    validateD1SourceCandidate(candidate);
    const {supabaseAdmin}=await import("@/integrations/supabase/client.server");
    // Never duplicate an existing Supabase book, even if under review.
    const existing=await (supabaseAdmin as any).from("books")
      .select("id").eq("source_scan_id","gutenberg:"+id).limit(1);
    if(existing.error)throw new Error("Gutenberg Supabase duplicate check unavailable");
    if((existing.data??[]).length){
      const held=await db.prepare(`INSERT INTO gutenberg_d1_import_attempts
        (gutenberg_id,attempt_count,status,last_error,last_attempt_at)
        VALUES (?,3,'hold','Edition already exists in Supabase',CURRENT_TIMESTAMP)
        ON CONFLICT(gutenberg_id) DO UPDATE SET
          attempt_count=3,status='hold',
          last_error='Edition already exists in Supabase',
          last_attempt_at=CURRENT_TIMESTAMP`).bind(id).run();
      if(!held.success)throw new Error("Duplicate hold checkpoint failed");
      return "skipped_existing";
    }

    const rawBytes=await getGutenbergAsset(id,"pg"+id+".txt",MAX_SOURCE_BYTES);
    const raw=new TextDecoder("utf-8",{fatal:true}).decode(rawBytes);
    // For exact-source backups reject files that would not roundtrip
    // byte-for-byte through UTF-8 (including BOM or malformed encodings).
    const roundtrip=new TextEncoder().encode(raw);
    if(roundtrip.byteLength!==rawBytes.byteLength ||
      roundtrip.some((byte,i)=>byte!==rawBytes[i])){
      throw new Error("Original source bytes cannot be losslessly represented");
    }
    const idPattern=new RegExp("\\[eBook #"+id+"\\]","iu");
    if(!idPattern.test(raw.slice(0,2000))){
      throw new Error("Original Gutenberg ebook ID does not match source identity");
    }
    const body=extractGutenbergBody(raw);
    // A cataloguing omission must not silently certify a newly translated,
    // modernized or republished edition with a separate living contributor.
    const heading=raw.slice(0,8000);
    if(/^\\s*(?:translated by|translator:|translation by|adapted by|editor:|edited by)\\b/imu.test(heading) ||
       /\\b(?:copyright|©)\\s*(?:\\(c\\)\\s*)?(?:19[5-9]\\d|20\\d{2})\\b/iu.test(heading)) {
      throw new Error("Modern contributor or copyright source notice requires manual review");
    }
    const chunks=sliceGutenbergExactText(body);
    const sha=await sha256Bytes(rawBytes);
    const bookId=await deterministicBookUuid(id);
    const identity={bookId,language:"English",sourceVersion:1};
    const content={
      schema:"seeparah-book-chunks-v1" as const,
      book_id:bookId,language:"English",source_version:1,chunks,
    };
    const serialized=JSON.stringify(content);
    const payloadHash=await archiveSha256(serialized);
    const byteCount=new TextEncoder().encode(serialized).byteLength;

    const r2=await withArchiveLock(db,bucket,async()=>{
      const originalKey=await saveExactOriginal(bucket,id,raw,sha);
      const reader=await writeVerifiedBookArchive(bucket,identity,chunks);
      if(reader.key!==bookArchiveKey(identity)||reader.sha256!==payloadHash ||
        reader.chunks!==chunks.length){
        throw new Error("Verified R2 book proof changed during import");
      }
      return {originalKey,key:reader.key};
    });

    // Both immutable R2 objects are now hash-verified. D1 batch() commits the
    // public edition and publisher checkpoint atomically; a failed batch
    // keeps the candidate eligible for a safe retry of immutable R2 objects.
    const publication=await db.batch([
      db.prepare(`INSERT INTO gutenberg_published_editions
        (gutenberg_id,language,edition_version,publication_status,rights_status,
         rights_evidence,r2_object_key,raw_sha256,content_format,raw_byte_count,
         chunk_count,content_verified_at,published_at,source_sha256,
         source_raw_bytes,source_url,source_archive_key)
        VALUES (?,'English',1,'published','verified',?,?,
          ?,'json-v1',?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,?,?,?,?)`)
        .bind(id,candidate.rights_evidence,r2.key,payloadHash,byteCount,
          chunks.length,sha,rawBytes.byteLength,
          "https://www.gutenberg.org/ebooks/"+id,r2.originalKey),
      db.prepare(`INSERT INTO gutenberg_d1_import_attempts
        (gutenberg_id,attempt_count,status,last_attempt_at,last_error)
        VALUES (?,1,'published',CURRENT_TIMESTAMP,NULL)
        ON CONFLICT(gutenberg_id) DO UPDATE SET
          status='published',last_error=NULL,last_attempt_at=CURRENT_TIMESTAMP`)
        .bind(id),
      db.prepare(`UPDATE gutenberg_catalog_pipeline_state
        SET published_count=published_count+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=1`),
    ]);
    if(publication.length!==3||publication.some(x=>!x.success)){
      throw new Error("D1 verified publication transaction failed");
    }
    console.log("[gutenberg-d1-import] verified new book published",id,
      chunks.length,payloadHash.slice(0,12));
    return "published";
  }catch(error){
    // An ordinary overlapping cron invocation is not a failed manuscript.
    // Leave the candidate eligible for the next minute without a rights hold.
    if(error instanceof ArchiveWriterBusyError)return "idle";
    await markImportFailure(db,id,error);
    console.error("[gutenberg-d1-import] safe import held/retry",id,
      error instanceof Error?error.message:"unknown");
    return "idle";
  }
}
