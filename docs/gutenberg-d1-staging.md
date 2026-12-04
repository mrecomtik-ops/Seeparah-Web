# Seeparah — Gutenberg D1 staging catalogue

## The distinction
The Project Gutenberg inventory (78,518 source metadata records) is **not** the same as published Seeparah books. Existing published books are still in Supabase, with reader access controlled by server-side publication and rights checks. Supabase Free is read-only at approximately 1,573 MB, preventing Gutenberg publication.

This staging step copies the **existing source metadata only**, directly from the Supabase Gutenberg inventory to a separate Cloudflare D1 Free database. No book is automatically approved or published. This lets us prepare a metadata home that can eventually scale beyond Supabase's 500 MB database limit without adding public websites.

## Assets in the existing Seeparah Cloudflare account

- D1 database: `seeparah-gutenberg-catalog` (UUID `174252dd-f163-4ef1-9678-d9c38d0f8138`)
- Database schema: `gutenberg_catalog_sources`, `gutenberg_published_editions`, `gutenberg_catalog_pipeline_state`
- Isolated Worker binding: `SEEPARAH_GUTENBERG_CATALOG` in existing `seeparah-web`
- Production reader still uses Supabase for published books, and authenticated client access unchanged

The D1 schema enforces that `gutenberg_published_editions.publication_status='published'` requires verified rights and evidence, a verified R2 archive key, a content SHA-256 and an explicit publication timestamp.

## Safety and operations

- Only one bounded metadata batch of **250 official records** per existing `catalogue-discovery` cron tick. This is not a new scheduled trigger, avoiding Cloudflare Workers Free trigger exhaustion.
- D1 copies with **one bound JSON parameter** and `json_each(?)`; title/author strings are never interpolated into SQL.
- The Supabase query is SELECT-only. D1 `batch()` ensures that a source insert and the progress cursor update succeed or fail together.
- D1 starts **paused**, and the binding must be present and CI green before unpausing. The existing 50-record direct pilot was copied successfully and verified separately.
- **Important D1 size correction:** the D1 REST/Workers query engine rejects `PRAGMA page_count` and `PRAGMA page_size` with `SQLITE_AUTH`. The staging job does not use them. Instead the D1 cursor includes `estimated_storage_bytes` and every batch reserves **8x its UTF-8 JSON bytes, at least 2 KB per row**, committed atomically with the cursor. The estimated budget stops at **475,000,000 bytes** (95% of D1 Free's 500 MB per-database limit), but it is intentionally conservative, **not exact provider-reported usage**. Monitor the actual D1 database size through the Cloudflare dashboard/API, and pause earlier if reported disk usage approaches the free allowance.
- Re-run is safe: INSERT OR IGNORE on immutable Gutenberg identity. The existing 50-record pilot will be reprocessed without duplicate rows.
- Every previously verified rights hold remains a hold. Unknown/unreviewed material remains unreviewed, never silently accepted.
- The R2 user-defined stop at **9,500,000,000 bytes** remains separate and unchanged.

## Steps after staged metadata reaches inventory count

1. Create and test a Gutenberg publication pipeline that stores verified, rights-cleared complete edition bytes in R2 and metadata / navigation in D1, preserving the actual source identity and hashes.
2. Add separate staging reader support and library merging with existing Supabase books; confirm search, TOC, access control, mobile offline download, cover URLs and accessibility.
3. Only then activate D1-backed published editions and update Seeparah's actual published count. No labels should represent 78,518 source records as 78,518 published books.
4. Move verified *existing* Supabase book chunks and all translation/draft variants to R2, making backups before any deletion; the current book_chunks DELETE trigger unpublishes approved/published books.
5. Use Supabase's documented manual `BEGIN READ WRITE`/SQL Editor recovery steps only after a full verified backup, controlled reader cutover and trigger-aware database cleanup. Supabase's read-only mode is not itself a reason to discard source data.

These steps require further development and QA; do not represent the catalogue staging feature alone as successful new book publication.
