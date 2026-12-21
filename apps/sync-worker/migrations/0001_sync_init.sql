CREATE TABLE IF NOT EXISTS sync_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('cursor', '0');

CREATE TABLE IF NOT EXISTS sync_folders (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	sort_order INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	deleted_at INTEGER,
	rev INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_folders_rev ON sync_folders(rev);

CREATE TABLE IF NOT EXISTS sync_feeds (
	id TEXT PRIMARY KEY,
	folder_id TEXT,
	type TEXT NOT NULL DEFAULT 'rss',
	title TEXT NOT NULL,
	feed_url TEXT NOT NULL UNIQUE,
	site_url TEXT,
	description TEXT,
	icon_url TEXT,
	fulltext_mode TEXT NOT NULL DEFAULT 'auto',
	fetch_interval_min INTEGER NOT NULL DEFAULT 30,
	updated_at INTEGER NOT NULL,
	deleted_at INTEGER,
	rev INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_feeds_rev ON sync_feeds(rev);

CREATE TABLE IF NOT EXISTS sync_article_states (
	article_key TEXT PRIMARY KEY,
	feed_url TEXT,
	article_url TEXT,
	title TEXT,
	is_read INTEGER NOT NULL DEFAULT 0,
	is_starred INTEGER NOT NULL DEFAULT 0,
	is_archived INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	rev INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_states_rev ON sync_article_states(rev);

CREATE TABLE IF NOT EXISTS sync_email_inbox (
	id TEXT PRIMARY KEY,
	envelope_from TEXT NOT NULL,
	envelope_to TEXT NOT NULL,
	subject TEXT,
	received_at INTEGER NOT NULL,
	r2_key TEXT,
	raw_email_b64 TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_email_inbox_received ON sync_email_inbox(received_at ASC);
