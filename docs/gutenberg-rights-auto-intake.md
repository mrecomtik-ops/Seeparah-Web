# Seeparah Gutenberg automatic intake — exact-source verification

As of 10 December 2026, D1 holds 78,518 **bibliographic records**, not 78,518 hosted manuscripts. The R2/D1 publisher from PR #253 correctly published 3 books and then had no eligible candidates.

## New intake architecture

On each existing `* * * * *` Worker cron, try to publish **one** rights-verified source to private R2+D1. If no candidate is eligible, independently screen **one** likely historical English original from the D1 Gutenberg inventory.

An edition is auto-verified only when:
- It matches the official Gutenberg catalogue identity, a sole historical author with death year 1400–1900, one English text source, and no catalogue contributor ambiguity.
- The **exact ID** Gutenberg RDF explicitly states `Public domain in the USA.` and the separate **exact ID** Gutendex record confirms `copyright=false`, when Gutendex is available. If Gutendex times out, only an exact-ID Gutenberg RDF containing a unique matching title, original author, death date, English language and no additional contributor-role or modern-edition signals can be used. These are independently cross-checked against the official Gutenberg weekly CSV. The fallback is **not falsely described as a third-party copyright verification**: both surviving sources are Gutenberg records, and raw source text must pass full byte-level verification before publication.
- Title, author surname, death year, language and plain-text availability match between independent sources.
- Named translators/editors, translations, modern editions, unknown rights or lifespan inconsistencies are held.
- Original publication year is left **NULL** when not independently verified. This explicitly avoids fictional print years; the reader uses the original Gutenberg source landing-page link.

Each review decision (verified/hold/retry), its evidence, and the last screened Gutenberg ID are durably checkpointed in private D1 tables. Network errors get three attempts and then a hold; a bad record never blocks every subsequent title.

Existing publishing checks remain:
- No existing `gutenberg:<id>` book in Supabase (including in-review, so no duplicate publications).
- Official Gutenberg text retains correct ebook ID, exact original bytes and complete START/END boundaries.
- Modern copyright and translation notices in the header block automatic publication.
- Original source and lossless reader JSON are stored in **private R2**, with independent SHA-256 readback verification.
- D1 `published` edition and importer checkpoint commit atomically. The reader only serves independently verified editions.
- Fail closed at **9.5 GB R2 Standard** storage; no extra paid tiers. Cloudflare Free Worker request/CPU constraints and D1 size still apply.

## D1 state and rollout

Database `seeparah-gutenberg-catalog`, tables `gutenberg_rights_screen_state` (starts `paused=1`) and `gutenberg_rights_screen_reviews` installed before deployment. **Only unpause after CI passes, Cloudflare deploy success, and the new Worker binding is verified.** Recheck after at least two cron ticks, then confirm D1 source rights decisions, new published edition, archive SHA and reader HTTP response.

## Limits

This is a **conservative initial automated eligibility pass**, not blanket approval for all Gutenberg books. Multilingual translations, sacred texts, anonymous works and authors who died later than 1900 require a different rights policy and extra source/edition verification. Project Gutenberg's US status is not a worldwide redistribution license; region-specific concerns remain. The main library still counts only Supabase books and needs separate D1 search/count integration. The old Postgres table remains over quota and read-only; do not drop text, overwrite rights approvals or bypass the source-edit trigger.

Official policies:
- https://www.gutenberg.org/policy/permission.html
- https://www.gutenberg.org/policy/license
