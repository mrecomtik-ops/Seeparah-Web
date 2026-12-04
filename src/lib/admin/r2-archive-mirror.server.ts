/**
 * Scheduled R2 archival of existing published source-language books.
 *
 * Runs inside the existing seeparah-web Worker, which already has Supabase
 * service-role credentials. It needs NO new secret and makes no DB writes.
 * Every copy is hash-verified on readback; the reader remains on PostgreSQL
 * until separately approved R2 activation markers are added after QA.
 *
 * This task does not publish Gutenberg records, delete Postgres chunks, or
 * bypass rights/source validation. The 95% limit is checked before ALL puts.
 */
import {
  writeVerifiedBookArchive,
  type ArchivedChunk,
  type PrivateArchiveBucket,
} from "@/lib/r2-book-archive.server";
import {
  assertBucketHasCapacity,
  R2StorageStoppedError,
} from "@/lib/r2-storage-quota.server";

const CURSOR_KEY = "book-text/migration/cursor-v1.json";
const LOCK_KEY = "book-text/_operator-upload-lock";
const MAX_CHUNKS = 500;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** Workers Free external subrequest budget is finite. Three editions, each
 * with a durable checkpoint, leave headroom for every hash and quota check. */
export const MAX_MIRROR_BOOKS_PER_TICK = 3;

type StoredProgress = {
  schema: "seeparah-r2-mirror-progress-v1";
  lastBookId: string;
  mirrored: number;
  skipped: number;
  complete: boolean;
};

type BookCandidate = {
  id: string;
  source_language: string;
  source_version: number;
  total_chunks: number;
};

export const INITIAL_PROGRESS: StoredProgress = {
  schema: "seeparah-r2-mirror-progress-v1",
  lastBookId: "",
  mirrored: 0,
  skipped: 0,
  complete: false,
};

export function safeMirrorProgress(raw: unknown): StoredProgress {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("R2 mirror cursor is invalid; migration stopped");
  }
  const input = raw as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
  if (input["schema"] !== INITIAL_PROGRESS.schema ||
    (input["lastBookId"] !== "" &&
      (typeof input["lastBookId"] !== "string" || !uuid.test(input["lastBookId"]))) ||
    !Number.isSafeInteger(input["mirrored"]) || Number(input["mirrored"]) < 0 ||
    !Number.isSafeInteger(input["skipped"]) || Number(input["skipped"]) < 0 ||
    typeof input["complete"] !== "boolean") {
    throw new Error("R2 mirror cursor is malformed; migration stopped");
  }
  return input as StoredProgress;
}

export function validateMirrorChunks(
  rows: unknown,
  expected: number,
): ArchivedChunk[] {
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > MAX_CHUNKS ||
    !Array.isArray(rows) || rows.length !== expected) {
    throw new Error("R2 mirror incomplete or oversized source edition");
  }
  let bytes = 0;
  const verified: ArchivedChunk[] = [];
  for (const [offset, value] of rows.entries()) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("R2 mirror source chunk is invalid");
    }
    const row = value as Record<string, unknown>;
    if (row["chunk_index"] !== offset || typeof row["content"] !== "string") {
      throw new Error("R2 mirror source chunks are truncated or unordered");
    }
    bytes += new TextEncoder().encode(row["content"]).byteLength;
    if (bytes > MAX_TEXT_BYTES) throw new Error("R2 mirror source exceeds bounded invocation");
    verified.push({ chunk_index: offset, content: row["content"] });
  }
  return verified;
}

async function withExclusiveMirror<T>(
  bucket: PrivateArchiveBucket,
  work: () => Promise<T>,
): Promise<T> {
  const nonce = crypto.randomUUID();
  // Every lock write also counts against the account's 95% storage budget.
  await assertBucketHasCapacity(bucket, 64);
  const lock = await bucket.put(LOCK_KEY, nonce, {
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (!lock) throw new R2StorageStoppedError("R2 upload lock held; stopping mirror");
  try {
    return await work();
  } finally {
    const current = await bucket.get(LOCK_KEY);
    if (!current || await current.text() !== nonce) {
      throw new Error("R2 lock ownership lost; inspect archive before proceeding");
    }
    await bucket.delete(LOCK_KEY);
  }
}

async function saveProgress(
  bucket: PrivateArchiveBucket,
  progress: StoredProgress,
): Promise<void> {
  const payload = JSON.stringify(progress);
  await assertBucketHasCapacity(bucket, new TextEncoder().encode(payload).byteLength);
  await bucket.put(CURSOR_KEY, payload, {
    httpMetadata: { contentType: "application/json" },
  });
  const readback = await bucket.get(CURSOR_KEY);
  if (!readback || await readback.text() !== payload) {
    throw new Error("R2 mirror progress readback mismatch");
  }
}

/** Call only from Cloudflare's authenticated internal scheduled() handler. */
export async function mirrorOnePublishedBookToR2(env: unknown): Promise<void> {
  const vars = env as { SEEPARAH_BOOK_ARCHIVE?: PrivateArchiveBucket } | null;
  const bucket = vars?.SEEPARAH_BOOK_ARCHIVE;
  if (!bucket || typeof bucket.list !== "function") {
    console.warn("[r2-mirror] private bucket not bound; no writes");
    return;
  }
  for (let attempt = 0; attempt < MAX_MIRROR_BOOKS_PER_TICK; attempt++) {
    const processed = await withExclusiveMirror(bucket, async (): Promise<boolean> => {
    const marker = await bucket.get(CURSOR_KEY);
    const progress = marker
      ? safeMirrorProgress(JSON.parse(await marker.text()))
      : { ...INITIAL_PROGRESS };
    if (progress.complete) return false;

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;
    let query = db.from("books")
      .select("id,source_language,source_version,total_chunks")
      .eq("status", "published")
      .eq("content_classification", "general");
    if (progress.lastBookId) query = query.gt("id", progress.lastBookId);
    const { data: book, error: bookError } = await query
      .order("id", { ascending: true }).limit(1).maybeSingle();
    if (bookError) throw new Error("R2 mirror library cursor query: " + bookError.message);
    if (!book) {
      await saveProgress(bucket, { ...progress, complete: true });
      return false;
    }
    const candidate = book as BookCandidate;
    const next = { ...progress, lastBookId: candidate.id };
    if (!Number.isSafeInteger(candidate.total_chunks) ||
      candidate.total_chunks < 1 || candidate.total_chunks > MAX_CHUNKS ||
      typeof candidate.source_language !== "string" ||
      !Number.isSafeInteger(candidate.source_version)) {
      // Skip and report as unmigrated; never change published content.
      await saveProgress(bucket, { ...next, skipped: next.skipped + 1 });
      return true;
    }
    const { data, error } = await db.from("book_chunks")
      .select("chunk_index,content")
      .eq("book_id", candidate.id)
      .eq("language", candidate.source_language)
      .eq("source_version", candidate.source_version)
      .eq("status", "published")
      .order("chunk_index", { ascending: true })
      .limit(MAX_CHUNKS + 1);
    if (error) throw new Error("R2 mirror published chunks query: " + error.message);
    let chunks: ArchivedChunk[];
    try {
      chunks = validateMirrorChunks(data, candidate.total_chunks);
    } catch (sourceError) {
      // Leave legacy database content untouched and advance to a new candidate;
      // problematic editions require a separate manual audit.
      console.warn("[r2-mirror] source failed completeness, skipped book", candidate.id,
        sourceError instanceof Error ? sourceError.message : "unknown");
      await saveProgress(bucket, { ...next, skipped: next.skipped + 1 });
      return true;
    }
    const proof = await writeVerifiedBookArchive(bucket, {
      bookId: candidate.id, language: candidate.source_language,
      sourceVersion: candidate.source_version,
    }, chunks);
    await saveProgress(bucket, { ...next, mirrored: next.mirrored + 1 });
    console.log("[r2-mirror] hash-verified published edition", candidate.id,
      proof.chunks, proof.sha256.slice(0, 12));
    return true;
    });
    if (!processed) break;
  }
}
