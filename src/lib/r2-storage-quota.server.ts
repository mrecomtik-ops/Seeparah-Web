/**
 * Fail-closed R2 storage budget for the Seeparah migration.
 *
 * Cloudflare Standard R2's 10 GB-month free allowance, interpreted
 * conservatively as a point-in-time object payload budget. This controls
 * THIS application's uploads; it does not cap third-party R2 writes,
 * billable request operations or absolute monthly charges.
 *
 * The bucket must be scanned fresh before each write or locked source/edition pair. This is
 * intentionally bounded, and refuses writes if the scan cannot complete.
 */
export const R2_FREE_STORAGE_BYTES = 10_000_000_000;
export const R2_STOP_BYTES = R2_FREE_STORAGE_BYTES;
export const R2_METADATA_RESERVE_BYTES = 2048;
// R2 may return short pages. Leave room for reads, writes and
// verification within a scheduled invocation's subrequest budget.
export const R2_MAX_LIST_PAGES = 40;

export interface R2ListPage {
  objects: Array<{ key: string; size: number }>;
  truncated: boolean;
  cursor?: string;
}
export interface R2ListBucket {
  list(options: { limit: number; cursor?: string }): Promise<R2ListPage>;
}

export class R2StorageStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "R2StorageStoppedError";
  }
}

/** A single corrupted/incomplete listing must never be interpreted as free space. */
export async function scanR2BucketUsage(bucket: R2ListBucket): Promise<{
  payloadBytes: number;
  budgetedBytes: number;
  objectCount: number;
}> {
  let payloadBytes = 0;
  let budgetedBytes = 0;
  let objectCount = 0;
  let cursor: string | undefined;
  const visited = new Set<string>();
  for (let page = 0; page < R2_MAX_LIST_PAGES; page++) {
    let list: R2ListPage;
    try {
      list = await bucket.list(cursor ? { limit: 1000, cursor } : { limit: 1000 });
    } catch {
      throw new R2StorageStoppedError("R2 listing unavailable, retry without penalizing the book");
    }
    if (!list || !Array.isArray(list.objects) || typeof list.truncated !== "boolean") {
      throw new R2StorageStoppedError("R2 usage check returned invalid listing; uploads stopped");
    }
    for (const object of list.objects) {
      if (typeof object?.key !== "string" || object.key.length === 0 ||
          !Number.isSafeInteger(object.size) || object.size < 0) {
        throw new R2StorageStoppedError("R2 object size is unavailable; uploads stopped");
      }
      payloadBytes += object.size;
      budgetedBytes += object.size + R2_METADATA_RESERVE_BYTES;
      objectCount++;
      if (!Number.isSafeInteger(budgetedBytes)) {
        throw new R2StorageStoppedError("R2 quota counter overflow; uploads stopped");
      }
    }
    if (!list.truncated) return { payloadBytes, budgetedBytes, objectCount };
    if (!list.cursor || visited.has(list.cursor)) {
      throw new R2StorageStoppedError("R2 usage pagination incomplete; uploads stopped");
    }
    visited.add(list.cursor);
    cursor = list.cursor;
  }
  throw new R2StorageStoppedError("R2 object count exceeds safe scan capacity; uploads stopped");
}

export function assertR2StorageBudget(
  usedBytes: number,
  newPayloadBytes: number,
  objectCount = 1,
): { limitBytes: number; projectedBytes: number; remainingBytes: number } {
  if (!Number.isSafeInteger(objectCount) || objectCount < 1 ||
      !Number.isSafeInteger(usedBytes) || usedBytes < 0 ||
      !Number.isSafeInteger(newPayloadBytes) || newPayloadBytes < 0) {
    throw new R2StorageStoppedError("R2 storage usage is unverified; uploads stopped");
  }
  const projectedBytes = usedBytes + newPayloadBytes + objectCount * R2_METADATA_RESERVE_BYTES;
  if (!Number.isSafeInteger(projectedBytes) || projectedBytes > R2_STOP_BYTES) {
    throw new R2StorageStoppedError(
      "R2 storage stop reached; further uploads paused until storage capacity is reviewed",
    );
  }
  return { limitBytes: R2_STOP_BYTES, projectedBytes,
    remainingBytes: R2_STOP_BYTES - projectedBytes };
}

/** Uploads always count every object in the private bucket, not just books. */
export async function assertBucketHasCapacity(
  bucket: R2ListBucket,
  newPayloadBytes: number,
  accountReportedBytes = 0,
  objectCount = 1,
): Promise<void> {
  const usage = await scanR2BucketUsage(bucket);
  // The account API can lag behind fresh object writes; use the larger value.
  // The account preflight also refuses any other bucket on this account.
  assertR2StorageBudget(Math.max(usage.budgetedBytes, accountReportedBytes), newPayloadBytes, objectCount);
}
