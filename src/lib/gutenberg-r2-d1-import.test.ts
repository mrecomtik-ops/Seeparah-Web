import { describe, expect, it } from "vitest";
import { sliceGutenbergExactText, validateD1SourceCandidate, validateGutenbergSourceHeading } from "./admin/gutenberg-r2-d1-import.server";

const approved={
  gutenberg_id:1,
  title:"The Declaration of Independence of the United States of America",
  authors:"Jefferson, Thomas, 1743-1826",
  languages:'["en"]',
  source_type:"Text",
  source_catalog_url:"https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv",
  rights_status:"verified",
  rights_evidence:"Original 1776 U.S. document; the exact Gutenberg #1 edition is public domain in the USA.",
  original_publication_year:1776,
  author_death_year:1826,
};

describe("Gutenberg Free R2+D1 importer safety",()=>{
  it("requires preverified rights, exact official inventory, a single safe language and a historical original",()=>{
    expect(()=>validateD1SourceCandidate(approved)).not.toThrow();
    expect(()=>validateD1SourceCandidate({...approved,rights_status:"unreviewed"})).toThrow();
    expect(()=>validateD1SourceCandidate({...approved,rights_evidence:""})).toThrow();
    expect(()=>validateD1SourceCandidate({...approved,source_catalog_url:"https://other.example/feed"})).toThrow();
    // A verified old author may lack an independently sourced first-print
    // year. Preserve NULL rather than inventing a false publication year.
    expect(()=>validateD1SourceCandidate({...approved,original_publication_year:null})).not.toThrow();
    expect(()=>validateD1SourceCandidate({...approved,author_death_year:null})).toThrow();
    expect(()=>validateD1SourceCandidate({...approved,author_death_year:1970})).toThrow();
    expect(()=>validateD1SourceCandidate({...approved,languages:'["fr"]'})).toThrow();
    expect(()=>validateD1SourceCandidate({...approved,gutenberg_id:-1})).toThrow();
  });
  it("flags actual contributor credits and modern notices in the manuscript header",()=>{
    for (const line of ["  Translated by Someone", "TRANSLATOR: Jane", "Editor: A. B.",
      "Translation by Jean", "Adapted by J", "Edited by Joe", "Copyright (c) 1950",
      "Copyright 1998", "© 2026", "Copyright © 2005"]) {
      expect(()=>validateGutenbergSourceHeading("Title\r\n"+line+"\r\n")).toThrow(/manual review/);
    }
    for (const line of ["The Editor's Memoirs", "Copyright 1900", "Original title",
      "He was translated by the narrator.", "Copyright laws may change."]) {
      expect(()=>validateGutenbergSourceHeading(line)).not.toThrow();
    }
  });
  it("preserves original Unicode code points and every character boundary",()=>{
    const text="Chapter One\n"+("A test — هاي हिंदी 中文\n".repeat(500));
    const result=sliceGutenbergExactText(text);
    expect(result.length).toBeGreaterThan(1);
    expect(result.every((c,i)=>c.chunk_index===i)).toBe(true);
    expect(result.map(c=>c.content).join("")).toBe(text);
    expect(result.every(c=>c.content.length<=3600)).toBe(true);
  });
  it("refuses empty or unbounded text rather than creating a partial book",()=>{
    expect(()=>sliceGutenbergExactText("tiny")).toThrow(/missing/);
    expect(()=>sliceGutenbergExactText("X".repeat(1_500_001))).toThrow(/oversized/);
  });
});
