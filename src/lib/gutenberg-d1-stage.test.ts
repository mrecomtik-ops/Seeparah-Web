import { describe, expect, it } from "vitest";
import {
  prepareD1CatalogBatch,
  assertD1CatalogCapacity,
  D1_CATALOG_BATCH_SIZE,
  D1_CATALOG_STOP_BYTES,
  estimateD1BatchBytes,
} from "./admin/gutenberg-d1-stage.server";

const source = {
  gutenberg_id: 1,
  title: "The Declaration of Independence",
  author_raw: "Jefferson, Thomas, 1743-1826",
  language_codes: ["en"],
  catalog_url: "https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv",
  source_type: "Text",
  catalog_issued: "1971-12-01",
  catalog_sha256: "a".repeat(64),
  rights_status: "unreviewed",
};

describe("Seeparah free D1 Gutenberg inventory staging", () => {
  it("stages metadata only without inferring rights or publication", () => {
    const converted = prepareD1CatalogBatch([source]);
    expect(converted).toHaveLength(1);
    expect(converted[0]).toMatchObject({
      id: 1,
      rights: "unreviewed",
      languages: '["en"]',
    });
    expect(converted[0]).not.toHaveProperty("publication_status");
    expect(D1_CATALOG_BATCH_SIZE).toBe(250);
  });

  it("preserves explicit rights holds, but never fabricates verified rights", () => {
    expect(prepareD1CatalogBatch([{...source, rights_status: "hold"}])[0]?.rights)
      .toBe("hold");
    expect(prepareD1CatalogBatch([{...source, rights_status: "some-unknown-value"}])[0]?.rights)
      .toBe("unreviewed");
  });

  it("fails closed on missing title, bogus catalog source and unordered identities", () => {
    expect(() => prepareD1CatalogBatch([{...source, title:""}])).toThrow();
    expect(() => prepareD1CatalogBatch([
      {...source, catalog_url:"https://example.com/not-official.csv"},
    ])).toThrow();
    expect(() => prepareD1CatalogBatch([
      {...source, gutenberg_id:2},
      {...source, gutenberg_id:1},
    ])).toThrow();
  });

  it("reserves 8x measured JSON bytes and a per-record floor", () => {
    expect(estimateD1BatchBytes(50000, 10)).toBe(400000);
    expect(estimateD1BatchBytes(200, 10)).toBe(20480);
    expect(() => estimateD1BatchBytes(-1, 2)).toThrow();
  });

  it("stops before D1 reaches 95 percent of Free 500 MB", () => {
    expect(D1_CATALOG_STOP_BYTES).toBe(475_000_000);
    expect(() => assertD1CatalogCapacity(0, 20000)).not.toThrow();
    expect(() => assertD1CatalogCapacity(D1_CATALOG_STOP_BYTES-100, 100))
      .toThrow(/95%/);
    expect(() => assertD1CatalogCapacity(-1, 1)).toThrow();
  });
});
