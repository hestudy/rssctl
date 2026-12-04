-- cf-rss implicit feedback & exposure-aware backlog decay (D1 / SQLite)

ALTER TABLE articles ADD COLUMN first_impressed_at INTEGER;
ALTER TABLE articles ADD COLUMN read_dwell_sec INTEGER NOT NULL DEFAULT 0;
ALTER TABLE articles ADD COLUMN outbound_clicked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE articles ADD COLUMN read_source TEXT
	CHECK (read_source IS NULL OR read_source IN (
		'open', 'manual', 'catchup', 'mark_all', 'digest', 'auto_decay_seen', 'auto_decay_ttl', 'dislike', 'mute'
	));

CREATE INDEX IF NOT EXISTS idx_articles_seen_decay
	ON articles (is_read, first_impressed_at)
	WHERE is_read = 0 AND first_impressed_at IS NOT NULL AND opened_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_read_source
	ON articles (read_source, read_at DESC)
	WHERE read_source IS NOT NULL;

INSERT OR IGNORE INTO settings (key, value) VALUES
	('seen_decay_hours', '24'),
	('seen_4star_decay_hours', '72'),
	('profile_evolution_draft_json', ''),
	('profile_evolution_last_run_at', '0');
