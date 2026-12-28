import { describe, expect, it } from "vitest";
import {
  activateVerifiedBookArchive,
  archiveSha256,
  bookArchiveKey,
  bookActivationKey,
  parseBookArchive,
  readActiveBookArchive,
  writeVerifiedBookArchive,
  type PrivateArchiveBucket,
} from "./r2-book-archive.server";
import { R2_STOP_BYTES } from "./r2-storage-quota.server";

const edition = {
  bookId: "ae26faf4-ac39-43f4-931a-73db719e9f14",
  language: "English",
  sourceVersion: 3,
};
const rows = [
  { chunk_index: 0, content: "The first page. \n" },
  { chunk_index: 1, content: "الصفحة الثانية — exact Unicode." },
];

function bucketFixture() {
  const objects = new Map<string, string>();
  const bucket: PrivateArchiveBucket = {
    async get(key) {
      const data = objects.get(key);
      return data === undefined ? null : { text: async () => data };
    },
    async put(key, content, options) {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
      objects.set(key, content); return {};
    },
    async delete(key) { objects.delete(key); },
    async list(options) {
      const entries = [...objects.entries()].sort(([a],[b]) => a.localeCompare(b));
      const start = Number(options.cursor ?? 0);
      const page = entries.slice(start,start+options.limit);
      const truncated = start + page.length < entries.length;
      return {
        objects: page.map(([key,body]) => ({
          key, size: new TextEncoder().encode(body).byteLength,
        })),
        truncated,
        ...(truncated ? { cursor: String(start+page.length) } : {}),
      };
    },
  };
  return { bucket, objects };
}

describe("Private R2 book archive migration safety", () => {
  it("retains exact chunk text, source version and order", async () => {
    const { bucket } = bucketFixture();
    const result = await writeVerifiedBookArchive(bucket, edition, rows);
    expect(result).toMatchObject({ key: bookArchiveKey(edition), chunks: 2 });
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Copy alone NEVER enables R2 reads. Explicitly QA and activate later.
    expect(await readActiveBookArchive(bucket, edition)).toBeNull();
    await activateVerifiedBookArchive(bucket, edition, result.sha256);
    expect(await readActiveBookArchive(bucket, edition)).toEqual(rows);
  });

  it("does not silently overwrite changed source bytes within a version", async () => {
    const { bucket } = bucketFixture();
    await writeVerifiedBookArchive(bucket, edition, rows);
    await expect(writeVerifiedBookArchive(bucket, edition, [
      { chunk_index: 0, content: "CHANGED" },
    ])).rejects.toThrow(/different bytes/);
  });

  it("fails closed on missing or corrupted activated content", async () => {
    const { bucket, objects } = bucketFixture();
    const result = await writeVerifiedBookArchive(bucket, edition, rows);
    await activateVerifiedBookArchive(bucket, edition, result.sha256);
    objects.set(bookArchiveKey(edition), "CORRUPTED");
    await expect(readActiveBookArchive(bucket, edition)).rejects.toThrow(/checksum/);
    objects.delete(bookArchiveKey(edition));
    await expect(readActiveBookArchive(bucket, edition)).rejects.toThrow(/missing/);
  });

  it("rejects reordered/duplicate chunks and identity changes", async () => {
    expect(() => parseBookArchive({
      schema: "seeparah-book-chunks-v1",
      book_id: edition.bookId, language: edition.language,
      source_version: edition.sourceVersion,
      chunks: [rows[1], rows[0]],
    }, edition)).toThrow(/unordered/);
    expect(() => bookArchiveKey({ ...edition, bookId: "../bad" })).toThrow(/identity/);
    expect(await archiveSha256("exact bytes")).toHaveLength(64);
    expect(bookActivationKey(edition)).toContain("/active/");
  });

  it("refuses a conflicting activation marker", async () => {
    const { bucket, objects } = bucketFixture();
    const result = await writeVerifiedBookArchive(bucket, edition, rows);
    objects.set(bookActivationKey(edition), JSON.stringify({ sha256: "f".repeat(64) }));
    await expect(activateVerifiedBookArchive(bucket, edition, result.sha256))
      .rejects.toThrow(/Conflicting/);
  });
});

describe("R2 storage cutoff", () => {
  it("rejects the next book when the bucket would exceed 10 GB", async () => {
    const { bucket, objects } = bucketFixture();
    bucket.list = async () => ({
      objects: [{ key: "existing-large-object", size: R2_STOP_BYTES - 1000 }],
      truncated: false,
    });
    await expect(writeVerifiedBookArchive(bucket, edition, rows))
      .rejects.toThrow(/storage stop/i);
    expect(objects.has(bookArchiveKey(edition))).toBe(false);
  });
  it("refuses to upload when the usage scan cannot finish", async () => {
    const { bucket } = bucketFixture();
    bucket.list = async () => ({ objects: [], truncated: true });
    await expect(writeVerifiedBookArchive(bucket, edition, rows))
      .rejects.toThrow(/pagination incomplete/i);
  });
});

describe("leased Gutenberg pair", () => {
  it("handles short pages past page 20 and resumes a partial write", async () => {
    const { bucket, objects } = bucketFixture();
    const text = "A source — اردو";
    const source = { gutenbergId: 58731, text, hash: await archiveSha256(text) };
    let scans = 0;
    bucket.list = async ({ cursor }) => {
      if (!cursor) scans++;
      const page = Number(cursor ?? 0);
      return { objects: [{key: String(page), size: 460_000_000}],
        truncated: page < 20, cursor: String(page+1) };
    };
    const write = () => writeVerifiedBookArchive(bucket, edition, rows, 0, source);
    const put = bucket.put;
    bucket.put = async (key, value, options) => {
      if (key === bookArchiveKey(edition)) throw new Error("interrupted");
      return put(key, value, options);
    };
    await expect(write()).rejects.toThrow(/interrupted/);
    expect(scans).toBe(1);
    expect(objects.size).toBe(1);
    bucket.put = put;
    const result = await write();
    expect(scans).toBe(2);
    expect(objects.get(result.sourceKey!)).toBe(text);
    expect(objects.size).toBe(2);
    await write();
    expect(scans).toBe(2);
    objects.set(result.sourceKey!, "corrupt");
    await expect(write()).rejects.toThrow(/differs/);
  });
  it("counts both metadata reserves before writing the first file", async () => {
    const { bucket, objects } = bucketFixture();
    const text = "original";
    bucket.list = async () => ({objects:[{key:"old", size:R2_STOP_BYTES-4000}], truncated:false});
    await expect(writeVerifiedBookArchive(bucket, edition, rows, 0, {
      gutenbergId: 5, text, hash: await archiveSha256(text),
    })).rejects.toThrow(/storage stop/);
    expect(objects.size).toBe(0);
  });
});
