-- cf-rss cross-feed article deduplication (Phases 1-3: deterministic, lexical, semantic)
-- Strictly additive migration: preserves all existing CHECK constraints, UNIQUE(feed_id, guid),
-- FTS5 triggers, and covering indexes.

-- 1. Article fingerprint, clustering, and semantic state columns
ALTER TABLE articles ADD COLUMN canonical_url TEXT;
ALTER TABLE articles ADD COLUMN canonical_url_hash TEXT;
ALTER TABLE articles ADD COLUMN norm_title_hash TEXT;
ALTER TABLE articles ADD COLUMN content_hash TEXT;
ALTER TABLE articles ADD COLUMN simhash_hi INTEGER;
ALTER TABLE articles ADD COLUMN simhash_lo INTEGER;
ALTER TABLE articles ADD COLUMN comments_url TEXT;
ALTER TABLE articles ADD COLUMN dedup_cluster_id TEXT;
ALTER TABLE articles ADD COLUMN canonical_article_id TEXT REFERENCES articles(id) ON DELETE SET NULL;
ALTER TABLE articles ADD COLUMN dedup_state TEXT NOT NULL DEFAULT 'none'
	CHECK (dedup_state IN ('none', 'canonical', 'duplicate', 'unmerged'));
ALTER TABLE articles ADD COLUMN dedup_sibling_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE articles ADD COLUMN dedup_match_reason TEXT;
ALTER TABLE articles ADD COLUMN dedup_score REAL;
ALTER TABLE articles ADD COLUMN semantic_state INTEGER NOT NULL DEFAULT 0;

-- 2. Per-feed deduplication policy and source authority role
ALTER TABLE feeds ADD COLUMN dedup_mode TEXT NOT NULL DEFAULT 'inherit'
	CHECK (dedup_mode IN ('inherit', 'enabled', 'disabled'));
ALTER TABLE feeds ADD COLUMN source_role TEXT NOT NULL DEFAULT 'auto'
	CHECK (source_role IN ('auto', 'original', 'aggregator'));

-- 3. Negative feedback exclusions (prevents re-merging user-unmerged pairs)
CREATE TABLE IF NOT EXISTS dedup_exclusions (
	id TEXT PRIMARY KEY,
	article_id_a TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
	article_id_b TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
	feed_pair_key TEXT,
	created_at INTEGER NOT NULL DEFAULT (unixepoch()),
	UNIQUE (article_id_a, article_id_b)
);

-- 4. Lean partial & covering D1 indexes (6 total; no SimHash band bloat)
CREATE INDEX IF NOT EXISTS idx_articles_canonical_url_hash
	ON articles (canonical_url_hash, published_at DESC)
	WHERE canonical_url_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_articles_norm_title_hash
	ON articles (norm_title_hash, published_at DESC)
	WHERE norm_title_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_articles_content_hash
	ON articles (content_hash, published_at DESC)
	WHERE content_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_articles_dedup_cluster
	ON articles (dedup_cluster_id)
	WHERE dedup_cluster_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_articles_canonical_id
	ON articles (canonical_article_id)
	WHERE canonical_article_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_articles_unread_feed_dedup
	ON articles (is_read, is_muted, is_disliked, canonical_article_id, feed_id, is_boosted, ai_score);

-- 5. Safety trigger: keep canonical dedup_sibling_count accurate on duplicate deletion
CREATE TRIGGER IF NOT EXISTS articles_dedup_ad AFTER DELETE ON articles
WHEN OLD.canonical_article_id IS NOT NULL
BEGIN
	UPDATE articles
	SET
		dedup_sibling_count = MAX(0, dedup_sibling_count - 1),
		dedup_state = CASE
			WHEN MAX(0, dedup_sibling_count - 1) = 0 AND dedup_state = 'canonical' THEN 'none'
			ELSE dedup_state
		END,
		dedup_cluster_id = CASE
			WHEN MAX(0, dedup_sibling_count - 1) = 0 AND dedup_state = 'canonical' THEN NULL
			ELSE dedup_cluster_id
		END
	WHERE id = OLD.canonical_article_id;
END;

-- 6. Default deduplication settings
INSERT OR IGNORE INTO settings (key, value) VALUES
	('dedup_enabled', 'true'),
	('dedup_sensitivity', 'balanced'),
	('dedup_window_hours', '72'),
	('dedup_keep_aggregator_links', 'true'),
	('dedup_semantic_enabled', 'true'),
	('dedup_llm_tiebreaker_enabled', 'false');
