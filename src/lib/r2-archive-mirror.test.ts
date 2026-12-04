import { describe, expect, it } from "vitest";
import {
  INITIAL_PROGRESS, safeMirrorProgress, validateMirrorChunks, MAX_MIRROR_BOOKS_PER_TICK,
} from "./admin/r2-archive-mirror.server";

describe("R2 scheduled archive safety gates", () => {
  it("caps each cron to three books within the Free plan request budget", () => {
    expect(MAX_MIRROR_BOOKS_PER_TICK).toBe(3);
  });

  it("accepts only a cursor with a valid UUID and bounded counters", () => {
    expect(safeMirrorProgress(INITIAL_PROGRESS)).toEqual(INITIAL_PROGRESS);
    const advanced={...INITIAL_PROGRESS,
      lastBookId:"355bb83f-6eda-45b8-8069-0e8c0f5a9ab2",mirrored:1};
    expect(safeMirrorProgress(advanced)).toEqual(advanced);
    expect(()=>safeMirrorProgress({...advanced,lastBookId:"../../bad"})).toThrow(/cursor/);
    expect(()=>safeMirrorProgress({...advanced,mirrored:-1})).toThrow(/cursor/);
    expect(()=>safeMirrorProgress({...advanced,complete:"yes"})).toThrow(/cursor/);
  });

  it("refuses any book with missing, extra, duplicate or reordered chunks", () => {
    const chunks=[
      {chunk_index:0,content:"Exact first page"},
      {chunk_index:1,content:"Second\n page"},
    ];
    expect(validateMirrorChunks(chunks,2)).toEqual(chunks);
    expect(()=>validateMirrorChunks(chunks,3)).toThrow(/incomplete|oversized/);
    expect(()=>validateMirrorChunks(chunks,1)).toThrow(/incomplete|oversized/);
    expect(()=>validateMirrorChunks([chunks[1],chunks[0]],2)).toThrow(/truncated|unordered/);
    expect(()=>validateMirrorChunks([chunks[0],chunks[0]],2)).toThrow(/truncated|unordered/);
    expect(()=>validateMirrorChunks(chunks,501)).toThrow(/incomplete|oversized/);
    expect(()=>validateMirrorChunks([{chunk_index:0,content:"x".repeat(2*1024*1024+1)}],1))
      .toThrow(/bounded invocation/);
  });
});
