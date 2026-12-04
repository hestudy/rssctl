-- cf-rss reader display metadata: word count, reading time, cover image, and podcast/media enclosures
-- Strictly additive migration: all new columns are nullable and preserve existing constraints/indexes.

ALTER TABLE articles ADD COLUMN word_count INTEGER;
ALTER TABLE articles ADD COLUMN reading_time_min INTEGER;
ALTER TABLE articles ADD COLUMN cover_image_url TEXT;
ALTER TABLE articles ADD COLUMN enclosure_url TEXT;
ALTER TABLE articles ADD COLUMN enclosure_type TEXT;
ALTER TABLE articles ADD COLUMN enclosure_duration INTEGER;

INSERT OR IGNORE INTO settings (key, value) VALUES
	('reader_prefs', '');
