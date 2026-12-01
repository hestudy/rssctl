-- cf-rss initial schema (D1 / SQLite + FTS5)

PRAGMA foreign_keys = ON;

-- 1. Folders / Categories
CREATE TABLE IF NOT EXISTS folders (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	sort_order INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- 2. Feeds (supports both RSS/Atom/JSON feeds and Newsletter virtual feeds)
CREATE TABLE IF NOT EXISTS feeds (
	id TEXT PRIMARY KEY,
	folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
	type TEXT NOT NULL DEFAULT 'rss' CHECK (type IN ('rss', 'newsletter')),
	title TEXT NOT NULL,
	feed_url TEXT NOT NULL UNIQUE,
	site_url TEXT,
	description TEXT,
	icon_url TEXT,
	-- Scheduling & conditional GET state
	etag TEXT,
	last_modified TEXT,
	fetch_interval_min INTEGER NOT NULL DEFAULT 30,
	next_fetch_at INTEGER NOT NULL DEFAULT 0,
	last_fetched_at INTEGER,
	error_count INTEGER NOT NULL DEFAULT 0,
	last_error TEXT,
	is_paused INTEGER NOT NULL DEFAULT 0,
	-- Per-feed automation policies
	fulltext_mode TEXT NOT NULL DEFAULT 'auto' CHECK (fulltext_mode IN ('auto', 'always', 'browser', 'off')),
	ai_summary_enabled INTEGER NOT NULL DEFAULT 1,
	auto_translate INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL DEFAULT (unixepoch()),
	updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_feeds_due ON feeds (type, is_paused, next_fetch_at);
CREATE INDEX IF NOT EXISTS idx_feeds_folder ON feeds (folder_id);

-- 3. Articles
CREATE TABLE IF NOT EXISTS articles (
	id TEXT PRIMARY KEY,
	feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
	guid TEXT NOT NULL,
	url TEXT,
	title TEXT NOT NULL,
	title_zh TEXT,
	author TEXT,
	published_at INTEGER NOT NULL DEFAULT (unixepoch()),
	fetched_at INTEGER NOT NULL DEFAULT (unixepoch()),
	-- Content references (large payloads stored in R2)
	excerpt TEXT NOT NULL DEFAULT '',
	content_r2_key TEXT,
	translation_r2_key TEXT,
	raw_email_r2_key TEXT,
	fulltext_status TEXT NOT NULL DEFAULT 'rss' CHECK (fulltext_status IN ('rss', 'fetched', 'browser', 'failed', 'email')),
	-- AI enrichment
	ai_tldr TEXT,
	ai_points_json TEXT,
	ai_tags_json TEXT,
	ai_score INTEGER CHECK (ai_score IS NULL OR (ai_score >= 1 AND ai_score <= 5)),
	ai_status TEXT NOT NULL DEFAULT 'pending' CHECK (ai_status IN ('pending', 'processing', 'done', 'failed', 'skipped')),
	ai_error TEXT,
	-- Reading state
	is_read INTEGER NOT NULL DEFAULT 0,
	is_starred INTEGER NOT NULL DEFAULT 0,
	read_at INTEGER,
	UNIQUE (feed_id, guid)
);

CREATE INDEX IF NOT EXISTS idx_articles_feed_pub ON articles (feed_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_unread_pub ON articles (is_read, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_starred_pub ON articles (is_starred, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_pub ON articles (published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_score_pub ON articles (ai_score, published_at DESC);

-- 4. FTS5 full-text search index over articles metadata & AI summaries
CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
	title,
	title_zh,
	ai_tldr,
	excerpt,
	content='articles',
	content_rowid='rowid',
	tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS articles_ai AFTER INSERT ON articles BEGIN
	INSERT INTO articles_fts(rowid, title, title_zh, ai_tldr, excerpt)
	VALUES (new.rowid, new.title, COALESCE(new.title_zh, ''), COALESCE(new.ai_tldr, ''), COALESCE(new.excerpt, ''));
END;

CREATE TRIGGER IF NOT EXISTS articles_ad AFTER DELETE ON articles BEGIN
	INSERT INTO articles_fts(articles_fts, rowid, title, title_zh, ai_tldr, excerpt)
	VALUES ('delete', old.rowid, old.title, COALESCE(old.title_zh, ''), COALESCE(old.ai_tldr, ''), COALESCE(old.excerpt, ''));
END;

CREATE TRIGGER IF NOT EXISTS articles_au AFTER UPDATE OF title, title_zh, ai_tldr, excerpt ON articles BEGIN
	INSERT INTO articles_fts(articles_fts, rowid, title, title_zh, ai_tldr, excerpt)
	VALUES ('delete', old.rowid, old.title, COALESCE(old.title_zh, ''), COALESCE(old.ai_tldr, ''), COALESCE(old.excerpt, ''));
	INSERT INTO articles_fts(rowid, title, title_zh, ai_tldr, excerpt)
	VALUES (new.rowid, new.title, COALESCE(new.title_zh, ''), COALESCE(new.ai_tldr, ''), COALESCE(new.excerpt, ''));
END;

-- 5. Daily AI Digests
CREATE TABLE IF NOT EXISTS digests (
	id TEXT PRIMARY KEY,
	digest_date TEXT NOT NULL UNIQUE,
	title TEXT NOT NULL,
	content_md TEXT NOT NULL,
	article_ids_json TEXT NOT NULL DEFAULT '[]',
	article_count INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- 6. App Settings (key-value overrides editable from Web UI)
CREATE TABLE IF NOT EXISTS settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Default folders
INSERT OR IGNORE INTO folders (id, name, sort_order) VALUES
	('folder-tech', '科技与工程', 10),
	('folder-ai', 'AI 与前沿', 20),
	('folder-newsletter', 'Newsletters', 30);

-- Default settings
INSERT OR IGNORE INTO settings (key, value) VALUES
	('ai_enabled', 'true'),
	('ai_provider', 'workers-ai'),
	('ai_model', '@cf/meta/llama-3.1-8b-instruct-fast'),
	('external_ai_base_url', ''),
	('external_ai_model', ''),
	('target_language', 'zh-CN'),
	('digest_min_score', '4'),
	('default_fulltext_mode', 'auto'),
	('newsletter_address', 'news@yourdomain.com');
