-- Seeparah Gutenberg publisher lease — 2026-12-16
-- Apply once to the Cloudflare D1 seeparah-gutenberg-catalog database.
-- Deployed to production 2026-12-16; idempotent for new environments.
-- The lease replaces a permanent R2 writer-lock object which could strand
-- future books after an aborted Worker invocation.
CREATE TABLE IF NOT EXISTS gutenberg_publisher_lease (
  id INTEGER PRIMARY KEY CHECK(id=1),
  owner TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  acquired_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- No existing published editions, source rights, or attempts are changed
-- by this schema migration. The 15-minute lease expires automatically.
