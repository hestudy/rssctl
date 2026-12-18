-- cf-rss D1 write-amplification reduction (D1 / SQLite)
--
-- Motivation:
-- After migration 0008 eliminated D1 row-read exhaustion (>80M/day -> ~0.4M/day),
-- `articles` still carried 26 indexes (24 explicit + 2 autoindexes), causing
-- ~14-19 rows written per INSERT, 8 rows written per AI summary UPDATE, and
-- ~78k rows written/day (too close to the 100k/day Workers Free write cap).
--
-- Strategy (DROP-only -> near-zero deploy-day write cost, zero read regression):
-- 1. Drop unused full-table score indexes:
--    - `idx_articles_score100_pub`: sort uses `COALESCE(ai_score_100, ai_score*18)`,
--      so SQLite never picks this index, yet every INSERT (+1) and AI UPDATE (+2) maintained it.
--    - `idx_articles_score_pub`: high-score filter uses `(ai_score >= 4 OR is_boosted = 1)`,
--      and digest/health queries already bound by `fetched_at` / `published_at`.
-- 2. Consolidate four overlapping `fetched_at DESC` indexes down to `idx_articles_fetched_at`:
--    - `idx_articles_l2_fetched` (85% of table), `idx_articles_ai_done_fetched` (33%),
--      and `idx_articles_title_translate_pending` (47%, also keyed on `title_zh` which
--      amplified every title translation UPDATE to 4 rows written).
--    - In recent 48h-72h windows, target row density is ~40%-85%, so `idx_articles_fetched_at`
--      satisfies `ORDER BY fetched_at DESC LIMIT 60/80/400` in ~150-470 rows with no TEMP B-TREE.
-- 3. Drop `idx_articles_unread_decay_pub`:
--    - Its key included `(ai_score, ai_status)`, adding +2 writes on every AI status
--      transition (`pending -> processing -> done/skipped/failed`), +1 on INSERT, and
--      +1 on mark-as-read.
--    - Hourly TTL auto-decay now includes `is_muted = 0 AND is_disliked = 0` so SQLite
--      reuses `idx_articles_unread_canonical_pub (published_at < ?)`.
-- 4. Refresh `sqlite_stat1` via `ANALYZE` so planner statistics stay accurate.

DROP INDEX IF EXISTS idx_articles_score100_pub;
DROP INDEX IF EXISTS idx_articles_score_pub;
DROP INDEX IF EXISTS idx_articles_ai_done_fetched;
DROP INDEX IF EXISTS idx_articles_l2_fetched;
DROP INDEX IF EXISTS idx_articles_title_translate_pending;
DROP INDEX IF EXISTS idx_articles_unread_decay_pub;

ANALYZE;
