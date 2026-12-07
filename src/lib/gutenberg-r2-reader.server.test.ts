import { describe, expect, it } from "vitest";
import { eligibleD1Publication, positiveGutenbergId } from "./gutenberg-r2-reader.server";

const approved = {
  gutenberg_id: 1,
  title: "The Declaration of Independence",
  authors: "Thomas Jefferson",
  language: "English",
  edition_version: 1,
  rights_evidence: "Original U.S. founding document, 1776; official Gutenberg public-domain confirmation",
  source_catalog_url: "https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv",
  r2_object_key: "book-text/v1/df250e0d-3d24-4076-9e6f-5be199d1c4f6/English/1.json",
  raw_sha256: "a".repeat(64),
  raw_byte_count: 5000,
  chunk_count: 5,
  content_format: "json-v1" as const,
};

describe("Gutenberg D1/R2 reader publication gating", () => {
  it("accepts only valid Gutenberg IDs", () => {
    expect(positiveGutenbergId("1")).toBe(1);
    for (const text of ["0", "0001", "-1", "10000000", "1x", ""]) {
      expect(positiveGutenbergId(text)).toBeNull();
    }
  });
  it("allows a complete checksum-backed approved edition", () => {
    expect(eligibleD1Publication(approved)).toBe(true);
  });
  it("refuses missing rights proof, invalid hash, oversized or inconsistent archive details", () => {
    expect(eligibleD1Publication({...approved, rights_evidence: ""})).toBe(false);
    expect(eligibleD1Publication({...approved, raw_sha256:"deadbeef"})).toBe(false);
    expect(eligibleD1Publication({...approved, content_format: "gzip-v1"} as unknown as Parameters<typeof eligibleD1Publication>[0])).toBe(false);
    expect(eligibleD1Publication({...approved, raw_byte_count:26*1024*1024})).toBe(false);
    expect(eligibleD1Publication({...approved, chunk_count:0})).toBe(false);
    expect(eligibleD1Publication({...approved, r2_object_key:"https://public.example.com/a.txt"})).toBe(false);
    expect(eligibleD1Publication({...approved, r2_object_key:"../../book-text/v1/a/English/1.json"})).toBe(false);
  });
});
