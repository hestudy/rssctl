-- cf-rss AI enrichment v2: granular score, content type, metadata, structured digests, and new default settings
-- Strictly additive migration: preserves all existing CHECK constraints, FTS5 triggers, and covering indexes.

-- 1. Granular article AI enrichment columns
ALTER TABLE articles ADD COLUMN ai_score_100 INTEGER;
ALTER TABLE articles ADD COLUMN ai_content_type TEXT;
ALTER TABLE articles ADD COLUMN ai_meta_json TEXT;

CREATE INDEX IF NOT EXISTS idx_articles_score100_pub ON articles (ai_score_100 DESC, published_at DESC);

-- 2. Structured digest payload & coverage metadata
ALTER TABLE digests ADD COLUMN content_json TEXT;
ALTER TABLE digests ADD COLUMN meta_json TEXT;

-- 3. Default summary style, focus, and digest timezone settings
INSERT OR IGNORE INTO settings (key, value) VALUES
	('summary_style', 'sharp'),
	('summary_focus', ''),
	('digest_timezone', 'Asia/Shanghai');
