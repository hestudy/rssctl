-- cf-rss D1 read-amplification fix & query-planner optimization (D1 / SQLite)
--
-- Root cause of D1 daily row-read exhaustion (>80M rows/day on ~31k articles):
-- Without sqlite_stat1 (ANALYZE), SQLite treats equality predicates on low-cardinality
-- leading boolean columns (is_muted = 0, is_disliked = 0, is_starred = 0, is_read = 0)
-- as selective lookups and chooses those full-table boolean indexes OVER primary key
-- IN (...) lookups, hash IN (...) lookups, cluster lookups, and timestamp range indexes.
--
-- Fix:
-- 1. Drop full-table boolean-leading indexes that poison the SQLite query planner.
-- 2. Replace them with lean, targeted PARTIAL indexes (with no leading boolean keys)
--    matching actual hot query shapes so SQLite picks optimal plans even without stats.
-- 3. Maintain an O(1) trigger-backed counter for unmuted canonical article count.
-- 4. Run ANALYZE to populate sqlite_stat1 for accurate cardinality estimation.

-- 1. Drop low-cardinality leading-boolean indexes
DROP INDEX IF EXISTS idx_articles_noise;
DROP INDEX IF EXISTS idx_articles_disliked;
DROP INDEX IF EXISTS idx_articles_starred_pub;
DROP INDEX IF EXISTS idx_articles_starred_unmuted;
DROP INDEX IF EXISTS idx_articles_unread_pub;
DROP INDEX IF EXISTS idx_articles_unread_feed_signal;
DROP INDEX IF EXISTS idx_articles_unread_feed_dedup;
DROP INDEX IF EXISTS idx_articles_decay;
DROP INDEX IF EXISTS idx_articles_seen_decay;

-- 2. Partial indexes for rare boolean states (never hijack = 0 queries)
CREATE INDEX IF NOT EXISTS idx_articles_starred_only
	ON articles (published_at DESC, is_muted)
	WHERE is_starred = 1;

CREATE INDEX IF NOT EXISTS idx_articles_disliked_only
	ON articles (published_at DESC)
	WHERE is_disliked = 1;

-- 3. Partial covering index for sidebar unread counts (feeds & folders)
CREATE INDEX IF NOT EXISTS idx_articles_unread_feed_cover
	ON articles (feed_id, is_boosted, ai_score)
	WHERE is_read = 0 AND is_muted = 0 AND is_disliked = 0 AND canonical_article_id IS NULL;

-- 4. Partial index for unread inbox listing
CREATE INDEX IF NOT EXISTS idx_articles_unread_canonical_pub
	ON articles (published_at DESC, fetched_at DESC)
	WHERE is_read = 0 AND is_muted = 0 AND is_disliked = 0 AND canonical_article_id IS NULL;

-- 5. Partial index for AI 48h novelty dedup window (ai.ts)
CREATE INDEX IF NOT EXISTS idx_articles_ai_done_fetched
	ON articles (fetched_at DESC)
	WHERE ai_status = 'done' AND canonical_article_id IS NULL AND is_muted = 0;

-- 6. Partial index for Dedup L2 recent window (dedup.ts)
CREATE INDEX IF NOT EXISTS idx_articles_l2_fetched
	ON articles (fetched_at DESC)
	WHERE canonical_article_id IS NULL AND is_muted = 0 AND dedup_state != 'unmerged';

-- 7. Partial queue index for cron pending AI summary requeue (index.ts)
CREATE INDEX IF NOT EXISTS idx_articles_ai_pending
	ON articles (published_at DESC, is_boosted DESC, feed_id)
	WHERE ai_status = 'pending' AND canonical_article_id IS NULL AND is_muted = 0 AND is_disliked = 0;

-- 8. Partial queue index for semantic dedup drain (dedup.ts)
CREATE INDEX IF NOT EXISTS idx_articles_semantic_pending
	ON articles (published_at DESC)
	WHERE semantic_state = 0 AND canonical_article_id IS NULL AND is_muted = 0 AND is_disliked = 0 AND dedup_state != 'unmerged';

-- 9. Partial indexes for auto-decay TTL & exposure-aware passes (maintenance.ts)
CREATE INDEX IF NOT EXISTS idx_articles_unread_decay_pub
	ON articles (published_at, ai_score, ai_status, feed_id, dedup_cluster_id)
	WHERE is_read = 0 AND is_starred = 0 AND is_boosted = 0 AND canonical_article_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_seen_decay_v2
	ON articles (first_impressed_at, ai_score, ai_status, feed_id, dedup_cluster_id)
	WHERE is_read = 0 AND is_starred = 0 AND is_boosted = 0 AND canonical_article_id IS NULL
	  AND first_impressed_at IS NOT NULL AND opened_at IS NULL AND outbound_clicked = 0;

-- 10. Partial index for batch title translation drain (ai.ts)
CREATE INDEX IF NOT EXISTS idx_articles_title_translate_pending
	ON articles (fetched_at DESC, published_at DESC, title_zh)
	WHERE ai_status = 'skipped' AND canonical_article_id IS NULL AND is_muted = 0 AND is_disliked = 0;

-- 11. Partial indexes for implicit negative feedback lookup when explicit dislikes < 3 (ai.ts)
CREATE INDEX IF NOT EXISTS idx_articles_implicit_bounce
	ON articles (opened_at DESC)
	WHERE is_disliked = 0 AND is_starred = 0 AND is_muted = 0 AND outbound_clicked = 0
	  AND opened_at IS NOT NULL AND read_dwell_sec > 0 AND read_dwell_sec < 6;

CREATE INDEX IF NOT EXISTS idx_articles_implicit_skip
	ON articles (first_impressed_at DESC)
	WHERE is_disliked = 0 AND is_starred = 0 AND is_muted = 0 AND outbound_clicked = 0
	  AND ai_score >= 4 AND first_impressed_at IS NOT NULL AND opened_at IS NULL;

-- 12. O(1) trigger-backed counter for total unmuted canonical articles
CREATE TABLE IF NOT EXISTS stats_counters (
	key TEXT PRIMARY KEY,
	value INTEGER NOT NULL DEFAULT 0
);

INSERT OR REPLACE INTO stats_counters (key, value)
SELECT 'canonical_unmuted', COUNT(*)
FROM articles
WHERE is_muted = 0 AND canonical_article_id IS NULL;

CREATE TRIGGER IF NOT EXISTS articles_cnt_ai AFTER INSERT ON articles
WHEN NEW.is_muted = 0 AND NEW.canonical_article_id IS NULL
BEGIN
	UPDATE stats_counters SET value = value + 1 WHERE key = 'canonical_unmuted';
END;

CREATE TRIGGER IF NOT EXISTS articles_cnt_ad AFTER DELETE ON articles
WHEN OLD.is_muted = 0 AND OLD.canonical_article_id IS NULL
BEGIN
	UPDATE stats_counters SET value = MAX(0, value - 1) WHERE key = 'canonical_unmuted';
END;

CREATE TRIGGER IF NOT EXISTS articles_cnt_au_inc AFTER UPDATE OF is_muted, canonical_article_id ON articles
WHEN NOT (OLD.is_muted = 0 AND OLD.canonical_article_id IS NULL)
  AND (NEW.is_muted = 0 AND NEW.canonical_article_id IS NULL)
BEGIN
	UPDATE stats_counters SET value = value + 1 WHERE key = 'canonical_unmuted';
END;

CREATE TRIGGER IF NOT EXISTS articles_cnt_au_dec AFTER UPDATE OF is_muted, canonical_article_id ON articles
WHEN (OLD.is_muted = 0 AND OLD.canonical_article_id IS NULL)
  AND NOT (NEW.is_muted = 0 AND NEW.canonical_article_id IS NULL)
BEGIN
	UPDATE stats_counters SET value = MAX(0, value - 1) WHERE key = 'canonical_unmuted';
END;

-- 13. Populate sqlite_stat1 statistics for the D1 query planner
ANALYZE;
