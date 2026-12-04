-- cf-rss D1 query optimization indexes
-- Prevent correlated/full-table scans on unread counts, starred counts, and MAX(fetched_at)

CREATE INDEX IF NOT EXISTS idx_articles_unread_feed_signal
	ON articles (is_read, is_muted, is_disliked, feed_id, is_boosted, ai_score);

CREATE INDEX IF NOT EXISTS idx_articles_starred_unmuted
	ON articles (is_starred, is_muted);

CREATE INDEX IF NOT EXISTS idx_articles_fetched_at
	ON articles (fetched_at DESC);
