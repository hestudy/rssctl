-- cf-rss noise reduction & signal-to-noise suite (D1 / SQLite)

-- 1. Feed reading tiers: core (must-read) / normal / filter (high-signal only)
ALTER TABLE feeds ADD COLUMN tier TEXT NOT NULL DEFAULT 'normal' CHECK (tier IN ('core', 'normal', 'filter'));
CREATE INDEX IF NOT EXISTS idx_feeds_tier ON feeds (tier);

-- 2. Article noise flags, user feedback, and genuine open tracking
ALTER TABLE articles ADD COLUMN is_muted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE articles ADD COLUMN is_boosted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE articles ADD COLUMN is_disliked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE articles ADD COLUMN matched_rule_id TEXT;
ALTER TABLE articles ADD COLUMN opened_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_articles_noise ON articles (is_muted, is_disliked, is_read, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_decay ON articles (is_read, is_starred, is_boosted, ai_score, published_at);
CREATE INDEX IF NOT EXISTS idx_articles_disliked ON articles (is_disliked, published_at DESC);

-- 3. Pre-ingest filter rules (zero-AI mute / boost rules)
CREATE TABLE IF NOT EXISTS filter_rules (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	action TEXT NOT NULL CHECK (action IN ('mute', 'boost')),
	scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'folder', 'feed')),
	target_id TEXT,
	field TEXT NOT NULL DEFAULT 'title' CHECK (field IN ('title', 'content', 'author', 'url', 'any')),
	match_type TEXT NOT NULL DEFAULT 'keyword' CHECK (match_type IN ('keyword', 'regex')),
	pattern TEXT NOT NULL,
	is_enabled INTEGER NOT NULL DEFAULT 1,
	match_count INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL DEFAULT (unixepoch()),
	updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_filter_rules_enabled ON filter_rules (is_enabled, scope, target_id);

-- 4. Default personal interest profile & low-score time-decay settings
INSERT OR IGNORE INTO settings (key, value) VALUES
	('interest_topics', ''),
	('avoid_topics', ''),
	('auto_decay_enabled', 'true'),
	('auto_decay_hours', '72'),
	('auto_decay_max_score', '3');
