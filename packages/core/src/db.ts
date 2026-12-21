import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS folders (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	sort_order INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	deleted_at INTEGER,
	dirty INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS feeds (
	id TEXT PRIMARY KEY,
	folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
	type TEXT NOT NULL DEFAULT 'rss',
	title TEXT NOT NULL,
	feed_url TEXT NOT NULL UNIQUE,
	site_url TEXT,
	description TEXT,
	icon_url TEXT,
	fulltext_mode TEXT NOT NULL DEFAULT 'auto',
	fetch_interval_min INTEGER NOT NULL DEFAULT 30,
	etag TEXT,
	last_modified TEXT,
	last_fetched_at INTEGER,
	next_fetch_at INTEGER,
	error_count INTEGER NOT NULL DEFAULT 0,
	last_error TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	deleted_at INTEGER,
	dirty INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_feeds_folder ON feeds(folder_id);
CREATE INDEX IF NOT EXISTS idx_feeds_next_fetch ON feeds(next_fetch_at);

CREATE TABLE IF NOT EXISTS articles (
	id TEXT PRIMARY KEY,
	article_key TEXT NOT NULL UNIQUE,
	feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
	guid TEXT NOT NULL,
	title TEXT NOT NULL,
	url TEXT,
	author TEXT,
	published_at INTEGER NOT NULL,
	fetched_at INTEGER NOT NULL,
	excerpt TEXT NOT NULL DEFAULT '',
	content_html TEXT NOT NULL DEFAULT '',
	content_md TEXT NOT NULL DEFAULT '',
	fulltext_status TEXT NOT NULL DEFAULT 'rss',
	word_count INTEGER NOT NULL DEFAULT 0,
	is_read INTEGER NOT NULL DEFAULT 0,
	is_starred INTEGER NOT NULL DEFAULT 0,
	is_archived INTEGER NOT NULL DEFAULT 0,
	state_updated_at INTEGER NOT NULL DEFAULT 0,
	state_dirty INTEGER NOT NULL DEFAULT 0,
	tldr TEXT,
	summary TEXT,
	score INTEGER,
	tags_json TEXT NOT NULL DEFAULT '[]',
	title_zh TEXT,
	notes TEXT,
	annotated_by TEXT,
	annotated_at INTEGER,
	UNIQUE(feed_id, guid)
);

CREATE INDEX IF NOT EXISTS idx_articles_feed_pub ON articles(feed_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_pub ON articles(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_unread ON articles(is_read, is_archived, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_starred ON articles(is_starred, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_score ON articles(score DESC, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_state_dirty ON articles(state_dirty);

CREATE TABLE IF NOT EXISTS pending_states (
	article_key TEXT PRIMARY KEY,
	feed_url TEXT,
	article_url TEXT,
	title TEXT,
	is_read INTEGER NOT NULL DEFAULT 0,
	is_starred INTEGER NOT NULL DEFAULT 0,
	is_archived INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS digests (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	edition_date TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'daily',
	content_md TEXT NOT NULL,
	article_ids_json TEXT NOT NULL DEFAULT '[]',
	created_by TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_digests_date ON digests(edition_date DESC, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
	title,
	title_zh,
	tldr,
	summary,
	notes,
	content_md,
	author,
	tags_json,
	content='articles',
	content_rowid='rowid',
	tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS articles_ai AFTER INSERT ON articles BEGIN
	INSERT INTO articles_fts(rowid, title, title_zh, tldr, summary, notes, content_md, author, tags_json)
	VALUES (new.rowid, new.title, COALESCE(new.title_zh, ''), COALESCE(new.tldr, ''), COALESCE(new.summary, ''), COALESCE(new.notes, ''), new.content_md, COALESCE(new.author, ''), new.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS articles_ad AFTER DELETE ON articles BEGIN
	INSERT INTO articles_fts(articles_fts, rowid, title, title_zh, tldr, summary, notes, content_md, author, tags_json)
	VALUES ('delete', old.rowid, old.title, COALESCE(old.title_zh, ''), COALESCE(old.tldr, ''), COALESCE(old.summary, ''), COALESCE(old.notes, ''), old.content_md, COALESCE(old.author, ''), old.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS articles_au AFTER UPDATE OF title, title_zh, tldr, summary, notes, content_md, author, tags_json ON articles BEGIN
	INSERT INTO articles_fts(articles_fts, rowid, title, title_zh, tldr, summary, notes, content_md, author, tags_json)
	VALUES ('delete', old.rowid, old.title, COALESCE(old.title_zh, ''), COALESCE(old.tldr, ''), COALESCE(old.summary, ''), COALESCE(old.notes, ''), old.content_md, COALESCE(old.author, ''), old.tags_json);
	INSERT INTO articles_fts(rowid, title, title_zh, tldr, summary, notes, content_md, author, tags_json)
	VALUES (new.rowid, new.title, COALESCE(new.title_zh, ''), COALESCE(new.tldr, ''), COALESCE(new.summary, ''), COALESCE(new.notes, ''), new.content_md, COALESCE(new.author, ''), new.tags_json);
END;
`;

export function openDatabase(dbPath: string): DatabaseSync {
	if (dbPath !== ":memory:") {
		mkdirSync(dirname(dbPath), { recursive: true });
	}
	const db = new DatabaseSync(dbPath);
	db.exec("PRAGMA foreign_keys = ON;");
	if (dbPath !== ":memory:") {
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA synchronous = NORMAL;");
		db.exec("PRAGMA busy_timeout = 5000;");
	}
	db.exec(SCHEMA_SQL);
	return db;
}

export function getMeta(db: DatabaseSync, key: string): string | null {
	const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: string } | undefined;
	return typeof row?.value === "string" ? row.value : null;
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
	db.prepare(
		"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
	).run(key, value);
}
