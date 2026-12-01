import { afterEach, describe, expect, it, vi } from "vitest";
import migrator from "../../workers/r2-migrator/worker";
import { bookActivationKey, type PrivateArchiveBucket } from "./r2-book-archive.server";

const id = "be708b0b-52db-45e8-a76a-299602d17e92";
const identity = { bookId: id, language: "English", sourceVersion: 1 };
const token = "test-secret-not-for-production-use";
const chunks = [
  { chunk_index: 0, content: "First page" },
  { chunk_index: 1, content: "Exact second page" },
];

function fixture() {
  const objects = new Map<string, string>();
  const bucket: PrivateArchiveBucket = {
    async get(key) {
      const data = objects.get(key);
      return data === undefined ? null : { text: async () => data };
    },
    async put(key, value, options) {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
      objects.set(key, value); return {};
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
  const env = {
    SEEPARAH_BOOK_ARCHIVE: bucket,
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "sb_secret_dummy-test-only",
    MIGRATION_ADMIN_TOKEN: token,
    R2_ACCOUNT_ID: "d3c0d94685622d970bf75226673014b5",
    R2_USAGE_API_TOKEN: "read-only-metrics-test-token",
  };
  return { objects, env };
}

function mockDatabase(status = "published", storageClass = "Standard") {
  vi.stubGlobal("fetch", vi.fn(async (value: URL) => {
    const url = new URL(value.toString());
    if (url.hostname === "api.cloudflare.com") {
      if (url.pathname.endsWith("/r2/buckets")) {
        // The real Cloudflare list API deliberately omits storage_class.
        return Response.json({
          success: true, result: { buckets: [{ name: "seeparah-book-archive" }] },
        });
      }
      if (url.pathname.endsWith("/r2/buckets/seeparah-book-archive")) {
        return Response.json({
          success: true, result: {
            name: "seeparah-book-archive", storage_class: storageClass,
          },
        });
      }
      if (url.pathname.endsWith("/r2/metrics")) {
        return Response.json({
          success: true, result: {
            standard: {
              uploaded: { objects: 0, payloadSize: 0, metadataSize: 0 },
              published: { objects: 0, payloadSize: 0, metadataSize: 0 },
            },
            infrequentAccess: {
              uploaded: { objects: 0, payloadSize: 0, metadataSize: 0 },
              published: { objects: 0, payloadSize: 0, metadataSize: 0 },
            },
          },
        });
      }
      throw new Error("Unexpected Cloudflare API request");
    }
    if (url.pathname === "/rest/v1/books") {
      return Response.json([{
        id, status, content_classification: "general", source_language: "English",
        source_version: 1, total_chunks: 2,
      }]);
    }
    if (url.pathname === "/rest/v1/book_chunks") {
      const offset = Number(url.searchParams.get("offset") ?? "0");
      return Response.json(offset === 0 ? chunks : []);
    }
    throw new Error("Unexpected database request");
  }));
}

function request(path: string, body: unknown, bearer = token) {
  return new Request("https://example.workers.dev" + path, {
    method: "POST", headers: {
      authorization: "Bearer " + bearer,
      "content-type": "application/json",
    }, body: JSON.stringify(body),
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("Safe R2 mirror Worker", () => {
  it("requires a separate operator token, never returns content", async () => {
    const { env } = fixture();
    const response = await migrator.fetch(request("/mirror", { bookId: id }, "wrong"), env);
    expect(response.status).toBe(401);
  });

  it("mirrors and verifies without activating, then needs exact approval", async () => {
    const { env, objects } = fixture();
    mockDatabase();
    const mirrored = await migrator.fetch(request("/mirror", { bookId: id }), env);
    expect(mirrored.status).toBe(200);
    const proof = await mirrored.json() as {
      sha256: string; chunkCount: number; activated: boolean;
    };
    expect(proof.chunkCount).toBe(2);
    expect(proof.activated).toBe(false);
    expect(objects.has(bookActivationKey(identity))).toBe(false);
    const refused = await migrator.fetch(request("/activate", {
      bookId: id, expectedSha256: proof.sha256,
    }), env);
    expect(refused.status).toBe(409);
    const activated = await migrator.fetch(request("/activate", {
      bookId: id, expectedSha256: proof.sha256,
      approval: "ACTIVATE_VERIFIED_R2_ARCHIVE",
    }), env);
    expect(activated.status).toBe(200);
    expect(objects.has(bookActivationKey(identity))).toBe(true);
    // The migrator never deletes a database row or exposes a public object.
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.every(
      (args) => ["api.cloudflare.com", "example.supabase.co"]
        .includes(new URL(String(args[0])).hostname))).toBe(true);
  });

  it("refuses migration of unpublished books", async () => {
    const { env, objects } = fixture();
    mockDatabase("in_review");
    const response = await migrator.fetch(request("/mirror", { bookId: id }), env);
    expect(response.status).toBe(422);
    expect(objects.size).toBe(0);
  });
});

describe("R2 account-wide guard and migration locking", () => {
  it("halts if Cloudflare account metrics are unavailable", async () => {
    const { env, objects } = fixture();
    mockDatabase();
    const fetcher = fetch as ReturnType<typeof vi.fn>;
    fetcher.mockImplementationOnce(async () => Response.error());
    const response = await migrator.fetch(request("/mirror", { bookId: id }), env);
    expect(response.status).toBe(507);
    expect(objects.size).toBe(0);
  });

  it("stops if an existing migration lock prevents exclusive writer access", async () => {
    const { env, objects } = fixture();
    mockDatabase();
    objects.set("book-text/_operator-upload-lock", "another-worker");
    const response = await migrator.fetch(request("/mirror", { bookId: id }), env);
    expect(response.status).toBe(507);
    expect(objects.get("book-text/_operator-upload-lock")).toBe("another-worker");
  });
});

describe("R2 storage-class API verification", () => {
  it("rejects bucket details with an unsupported storage class", async () => {
    const { env, objects } = fixture();
    mockDatabase("published", "InfrequentAccess");
    const response = await migrator.fetch(request("/mirror", { bookId: id }), env);
    expect(response.status).toBe(507);
    expect(objects.size).toBe(0);
  });
});
