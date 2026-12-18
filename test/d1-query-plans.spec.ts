import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import migration0001 from "../migrations/0001_init.sql?raw";
import migration0002 from "../migrations/0002_noise_reduction.sql?raw";
import migration0003 from "../migrations/0003_d1_query_indexes.sql?raw";
import migration0004 from "../migrations/0004_ai_enrichment_v2.sql?raw";
import migration0005 from "../migrations/0005_article_dedup.sql?raw";
import migration0006 from "../migrations/0006_reader_display_metadata.sql?raw";
import migration0007 from "../migrations/0007_implicit_feedback.sql?raw";
import migration0008 from "../migrations/0008_d1_read_optimization.sql?raw";
import migration0009 from "../migrations/0009_d1_write_optimization.sql?raw";
import app from "../src/worker/app";
import { enrichArticleIfEligible, isNonRetryableAiQuotaError } from "../src/worker/services/ai";
import { countActionableFeedHealth, invalidateFeedHealthCountCache } from "../src/worker/services/maintenance";

function splitSqlStatements(sql: string): string[] {
	const cleaned = sql
		.split(/\r?\n/)
		.filter((line) => !line.trim().startsWith("--"))
		.join("\n");

	const statements: string[] = [];
	let current = "";
	let inTrigger = false;

	for (const chunk of cleaned.split(";")) {
		const trimmed = chunk.trim();
		if (!trimmed) continue;
		current = current ? `${current};\n${trimmed}` : trimmed;

		if (!inTrigger && /\bCREATE\s+TRIGGER\b/i.test(current)) {
			inTrigger = true;
		}
		if (inTrigger) {
			if (/\bEND\s*$/i.test(trimmed)) {
				statements.push(`${current};`);
				current = "";
				inTrigger = false;
			}
		} else {
			statements.push(`${current};`);
			current = "";
		}
	}
	if (current.trim()) statements.push(current.trim());
	return statements;
}

async function applyAllMigrations(db: D1Database): Promise<void> {
	for (const sql of [
		migration0001,
		migration0002,
		migration0003,
		migration0004,
		migration0005,
		migration0006,
		migration0007,
		migration0008,
		migration0009,
	]) {
		for (const stmt of splitSqlStatements(sql)) {
			if (/^PRAGMA\s+/i.test(stmt)) continue;
			try {
				await db.prepare(stmt).run();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/duplicate column name/i.test(msg)) continue;
				throw new Error(`Migration statement failed: ${stmt}\nError: ${msg}`);
			}
		}
	}
}

async function explain(db: D1Database, sql: string, binds: unknown[] = []): Promise<string> {
	const res = await db
		.prepare(`EXPLAIN QUERY PLAN ${sql}`)
		.bind(...binds)
		.all<{ detail?: string }>();
	return (res.results ?? []).map((r) => r.detail ?? "").join("\n");
}

describe("D1 read & write optimization regression guards (migrations 0008 + 0009)", () => {
	beforeAll(async () => {
		await applyAllMigrations(env.DB);
	});

	beforeEach(async () => {
		await env.DB.batch([
			env.DB.prepare("DELETE FROM dedup_exclusions"),
			env.DB.prepare("DELETE FROM articles"),
			env.DB.prepare("DELETE FROM feeds"),
			env.DB.prepare("DELETE FROM folders"),
			env.DB.prepare("DELETE FROM settings WHERE key IN ('health_action_count_cache', 'profile_evolution_draft_json')"),
		]);
		await env.DB.prepare("INSERT OR REPLACE INTO stats_counters (key, value) VALUES ('canonical_unmuted', 0)").run();
	});

	it("uses targeted partial/PK/hash indexes on all hot Worker queries and never falls back to low-cardinality boolean scans", async () => {
		const now = Math.floor(Date.now() / 1000);
		const cutoff = now - 72 * 3600;

		const checks: Array<{ name: string; sql: string; binds: unknown[]; expectMatch: RegExp; forbidMatch?: RegExp }> = [
			{
				name: "ai.ts 48h novelty window",
				sql: `SELECT id, title, title_zh, url, ai_score, ai_score_100, ai_meta_json, published_at, fetched_at
					FROM articles
					WHERE fetched_at >= ? AND id != ? AND canonical_article_id IS NULL AND is_muted = 0 AND ai_status = 'done'
					ORDER BY fetched_at DESC LIMIT 80`,
				binds: [cutoff, "a1"],
				expectMatch: /USING INDEX idx_articles_fetched_at/,
				forbidMatch: /TEMP B-TREE/,
			},
			{
				name: "dedup.ts sweepDuplicateCanonicals CTE",
				sql: `WITH recent AS MATERIALIZED (
					SELECT a.canonical_url_hash, a.feed_id
					FROM articles a
					WHERE a.published_at >= ?
					  AND +a.canonical_url_hash IS NOT NULL
					  AND a.canonical_article_id IS NULL
					  AND a.is_muted = 0
					  AND a.dedup_state != 'unmerged'
					ORDER BY a.published_at DESC
				)
				SELECT r.canonical_url_hash
				FROM recent r
				JOIN feeds f ON f.id = r.feed_id
				WHERE f.dedup_mode != 'disabled'
				GROUP BY r.canonical_url_hash
				HAVING COUNT(*) > 1
				LIMIT 50`,
				binds: [cutoff],
				expectMatch: /USING INDEX idx_articles_pub \(published_at>\?\)/,
			},
			{
				name: "dedup.ts L2 recent window",
				sql: `SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id
					WHERE a.fetched_at >= ? AND a.canonical_article_id IS NULL AND a.is_muted = 0 AND a.dedup_state != 'unmerged'
					ORDER BY a.fetched_at DESC LIMIT 400`,
				binds: [cutoff],
				expectMatch: /USING INDEX idx_articles_fetched_at/,
				forbidMatch: /TEMP B-TREE/,
			},
			{
				name: "dedup.ts L1 canonical_url_hash IN",
				sql: `SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id
					WHERE a.canonical_url_hash IS NOT NULL AND a.canonical_url_hash IN (?,?,?,?)
					  AND a.published_at >= ? AND a.canonical_article_id IS NULL AND a.is_muted = 0`,
				binds: ["h1", "h2", "h3", "h4", cutoff],
				expectMatch: /USING INDEX idx_articles_canonical_url_hash/,
			},
			{
				name: "dedup.ts L1 norm_title_hash IN",
				sql: `SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id
					WHERE a.norm_title_hash IS NOT NULL AND a.norm_title_hash IN (?,?,?,?)
					  AND a.published_at >= ? AND a.canonical_article_id IS NULL AND a.is_muted = 0`,
				binds: ["t1", "t2", "t3", "t4", cutoff],
				expectMatch: /USING INDEX idx_articles_norm_title_hash/,
			},
			{
				name: "dedup.ts L1 content_hash IN",
				sql: `SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id
					WHERE a.content_hash IS NOT NULL AND a.content_hash IN (?,?,?,?)
					  AND a.published_at >= ? AND a.canonical_article_id IS NULL AND a.is_muted = 0`,
				binds: ["c1", "c2", "c3", "c4", cutoff],
				expectMatch: /USING INDEX idx_articles_content_hash/,
			},
			{
				name: "dedup.ts semantic candidateIds id IN",
				sql: `SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id
					WHERE a.id IN (?,?,?) AND a.semantic_state = 0 AND a.canonical_article_id IS NULL
					  AND a.is_muted = 0 AND a.is_disliked = 0 AND a.dedup_state != 'unmerged' AND f.dedup_mode != 'disabled'
					ORDER BY a.published_at DESC`,
				binds: ["a1", "a2", "a3"],
				expectMatch: /USING INDEX sqlite_autoindex_articles_1 \(id=\?\)/,
			},
			{
				name: "dedup.ts semantic Vectorize history id IN",
				sql: `SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id
					WHERE a.id IN (?,?,?) AND a.canonical_article_id IS NULL AND a.is_muted = 0
					  AND a.dedup_state != 'unmerged' AND f.dedup_mode != 'disabled'`,
				binds: ["a1", "a2", "a3"],
				expectMatch: /USING INDEX sqlite_autoindex_articles_1 \(id=\?\)/,
			},
			{
				name: "dedup.ts semantic drain no candidateIds",
				sql: `SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id
					WHERE a.semantic_state = 0 AND a.canonical_article_id IS NULL AND a.is_muted = 0
					  AND a.is_disliked = 0 AND a.dedup_state != 'unmerged' AND f.dedup_mode != 'disabled'
					  AND a.published_at >= ?
					ORDER BY a.published_at DESC LIMIT 12`,
				binds: [cutoff],
				expectMatch: /USING INDEX idx_articles_semantic_pending/,
				forbidMatch: /TEMP B-TREE/,
			},
			{
				name: "index.ts cron pending AI requeue",
				sql: `SELECT a.id, a.feed_id FROM articles a JOIN feeds f ON f.id = a.feed_id
					WHERE a.ai_status = 'pending' AND a.canonical_article_id IS NULL AND a.is_muted = 0
					  AND a.is_disliked = 0 AND f.ai_summary_enabled = 1 AND a.published_at >= ?
					ORDER BY a.is_boosted DESC, a.published_at DESC LIMIT 6`,
				binds: [cutoff],
				expectMatch: /USING INDEX idx_articles_ai_pending/,
			},
			{
				name: "maintenance.ts TTL decay CTE",
				sql: `WITH candidates AS MATERIALIZED (
					SELECT a.id, a.feed_id, a.ai_score, a.ai_status, a.dedup_cluster_id
					FROM articles a
					WHERE a.is_read = 0 AND a.is_muted = 0 AND a.is_disliked = 0 AND a.is_starred = 0 AND a.is_boosted = 0
					  AND a.canonical_article_id IS NULL AND a.published_at < ?
				)
				SELECT c.id, c.dedup_cluster_id FROM candidates c
				WHERE ((c.ai_score IS NOT NULL AND c.ai_score <= ?) OR (c.ai_status = 'skipped' AND c.feed_id IN (SELECT id FROM feeds WHERE tier != 'core')))
				LIMIT 1000`,
				binds: [cutoff, 3],
				expectMatch: /USING INDEX idx_articles_unread_canonical_pub \(published_at<\?\)/,
			},
			{
				name: "maintenance.ts seen decay with upper bound",
				sql: `SELECT a.id, a.dedup_cluster_id FROM articles a
					WHERE a.is_read = 0 AND a.is_starred = 0 AND a.is_boosted = 0 AND a.canonical_article_id IS NULL
					  AND a.first_impressed_at IS NOT NULL AND a.first_impressed_at <= ?
					  AND a.opened_at IS NULL AND a.outbound_clicked = 0
					  AND ((a.first_impressed_at <= ? AND a.ai_score <= ?) OR (a.first_impressed_at <= ? AND a.ai_score = 4))
					LIMIT 1000`,
				binds: [cutoff, cutoff, 3, cutoff - 86400],
				expectMatch: /USING INDEX idx_articles_seen_decay_v2/,
			},
			{
				name: "maintenance.ts decay UPDATE by id IN",
				sql: `UPDATE articles SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, ?)
					WHERE is_read = 0 AND id IN (?,?,?,?)`,
				binds: [now, "auto_decay_ttl", "a1", "a2", "a3", "a4"],
				expectMatch: /USING INDEX sqlite_autoindex_articles_1 \(id=\?\)/,
			},
			{
				name: "maintenance.ts decay UPDATE by dedup_cluster_id IN",
				sql: `UPDATE articles SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, ?)
					WHERE is_read = 0 AND dedup_cluster_id IS NOT NULL AND dedup_cluster_id IN (?,?,?)`,
				binds: [now, "auto_decay_ttl", "c1", "c2", "c3"],
				expectMatch: /USING INDEX idx_articles_dedup_cluster/,
			},
			{
				name: "feeds.ts auto_archived_recent COUNT",
				sql: `SELECT COUNT(*) AS cnt FROM articles
					WHERE canonical_article_id IS NULL AND is_muted = 0
					  AND read_source IS NOT NULL AND read_source IN ('auto_decay_seen', 'auto_decay_ttl') AND read_at >= ?`,
				binds: [cutoff],
				expectMatch: /USING INDEX idx_articles_read_source/,
			},
			{
				name: "feeds.ts unread GROUP BY feed_id",
				sql: `SELECT feed_id, COUNT(*) AS raw_unread, SUM(CASE WHEN is_boosted = 1 OR ai_score >= 4 THEN 1 ELSE 0 END) AS high_score_unread
					FROM articles
					WHERE is_read = 0 AND is_muted = 0 AND is_disliked = 0 AND canonical_article_id IS NULL
					GROUP BY feed_id`,
				binds: [],
				expectMatch: /USING (?:COVERING )?INDEX idx_articles_unread_feed_cover/,
				forbidMatch: /TEMP B-TREE/,
			},
			{
				name: "ai.ts batch title translation drain",
				sql: `SELECT id, title FROM articles
					WHERE ai_status = 'skipped' AND canonical_article_id IS NULL AND is_muted = 0 AND is_disliked = 0
					  AND (title_zh IS NULL OR title_zh = '') AND fetched_at >= ?
					ORDER BY fetched_at DESC LIMIT 60`,
				binds: [cutoff],
				expectMatch: /USING INDEX idx_articles_fetched_at/,
				forbidMatch: /TEMP B-TREE/,
			},
			{
				name: "ai.ts implicit negative bounce",
				sql: `SELECT title, title_zh, COALESCE(opened_at, published_at) AS sort_ts FROM articles
					WHERE id != ? AND is_disliked = 0 AND is_starred = 0 AND is_muted = 0 AND outbound_clicked = 0
					  AND opened_at IS NOT NULL AND opened_at >= ? AND read_dwell_sec > 0 AND read_dwell_sec < 6
					  AND COALESCE(word_count, 400) >= 150
					ORDER BY opened_at DESC LIMIT 3`,
				binds: ["a1", cutoff],
				expectMatch: /USING INDEX idx_articles_implicit_bounce/,
			},
			{
				name: "ai.ts implicit negative skip",
				sql: `SELECT title, title_zh, COALESCE(first_impressed_at, published_at) AS sort_ts FROM articles
					WHERE id != ? AND is_disliked = 0 AND is_starred = 0 AND is_muted = 0 AND outbound_clicked = 0
					  AND ai_score >= 4 AND first_impressed_at IS NOT NULL AND first_impressed_at <= ? AND first_impressed_at >= ?
					  AND opened_at IS NULL AND COALESCE(ai_content_type, '') NOT IN ('news', 'release', 'roundup')
					  AND COALESCE(word_count, 400) >= 300
					ORDER BY first_impressed_at DESC LIMIT 3`,
				binds: ["a1", now - 86400, now - 30 * 86400],
				expectMatch: /USING INDEX idx_articles_implicit_skip/,
			},
		];

		for (const c of checks) {
			const plan = await explain(env.DB, c.sql, c.binds);
			expect(plan, `Plan mismatch for [${c.name}]:\n${plan}`).toMatch(c.expectMatch);
			if (c.forbidMatch) {
				expect(plan, `Forbidden plan op for [${c.name}]:\n${plan}`).not.toMatch(c.forbidMatch);
			}
		}
	});

	it("keeps trigger-backed stats_counters.canonical_unmuted exact across INSERT, mute, dedup fold, unmerge, and DELETE", async () => {
		const getCounter = async () => {
			const row = await env.DB.prepare("SELECT value FROM stats_counters WHERE key = 'canonical_unmuted'").first<{
				value: number;
			}>();
			return Number(row?.value ?? -1);
		};
		const getActual = async () => {
			const row = await env.DB.prepare(
				"SELECT COUNT(*) AS cnt FROM articles WHERE is_muted = 0 AND canonical_article_id IS NULL",
			).first<{ cnt: number }>();
			return Number(row?.cnt ?? -1);
		};

		await env.DB.prepare(
			"INSERT INTO feeds (id, type, title, feed_url) VALUES ('f1', 'rss', 'Feed 1', 'https://example.com/rss')",
		).run();

		// Insert 2 canonicals + 1 muted + 1 duplicate
		await env.DB.batch([
			env.DB.prepare("INSERT INTO articles (id, feed_id, guid, title, is_muted) VALUES ('a1', 'f1', 'g1', 'T1', 0)"),
			env.DB.prepare("INSERT INTO articles (id, feed_id, guid, title, is_muted) VALUES ('a2', 'f1', 'g2', 'T2', 0)"),
			env.DB.prepare("INSERT INTO articles (id, feed_id, guid, title, is_muted) VALUES ('a3', 'f1', 'g3', 'T3', 1)"),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, is_muted, canonical_article_id) VALUES ('a4', 'f1', 'g4', 'T4', 0, 'a1')",
			),
		]);
		expect(await getCounter()).toBe(2);
		expect(await getActual()).toBe(2);

		// Mute a2 -> counter drops to 1
		await env.DB.prepare("UPDATE articles SET is_muted = 1 WHERE id = 'a2'").run();
		expect(await getCounter()).toBe(1);
		expect(await getActual()).toBe(1);

		// Unmute a3 -> counter goes to 2
		await env.DB.prepare("UPDATE articles SET is_muted = 0 WHERE id = 'a3'").run();
		expect(await getCounter()).toBe(2);
		expect(await getActual()).toBe(2);

		// Fold a3 into a1 -> counter drops to 1
		await env.DB.prepare("UPDATE articles SET canonical_article_id = 'a1' WHERE id = 'a3'").run();
		expect(await getCounter()).toBe(1);
		expect(await getActual()).toBe(1);

		// Unmerge a4 -> counter goes to 2
		await env.DB.prepare("UPDATE articles SET canonical_article_id = NULL WHERE id = 'a4'").run();
		expect(await getCounter()).toBe(2);
		expect(await getActual()).toBe(2);

		// Verify /api/feeds uses exact counter
		const feedsRes = await app.request("/api/feeds", {}, env);
		expect(feedsRes.status).toBe(200);
		const payload = (await feedsRes.json()) as { counts: { total: number } };
		expect(payload.counts.total).toBe(2);

		// Delete a4 -> counter drops to 1
		await env.DB.prepare("DELETE FROM articles WHERE id = 'a4'").run();
		expect(await getCounter()).toBe(1);
		expect(await getActual()).toBe(1);
	});

	it("caches 30d feed-health actionable count with live draft updates and invalidates on feed mutations", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.prepare(
			"INSERT INTO feeds (id, type, title, feed_url, tier, error_count) VALUES ('f-err', 'rss', 'Broken', 'https://broken.example.com/rss', 'normal', 6)",
		).run();

		// First call computes & caches count = 1
		expect(await countActionableFeedHealth(env, 30)).toBe(1);

		// Adding a profile draft is reflected immediately even while feed count is cached
		await env.DB.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('profile_evolution_draft_json', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		)
			.bind(
				JSON.stringify({
					suggested_interest_topics: "SQLite",
					suggested_avoid_topics: "",
					reasoning: "test",
					positive_count: 5,
					negative_count: 5,
					generated_at: now,
				}),
				now,
			)
			.run();
		expect(await countActionableFeedHealth(env, 30)).toBe(2);

		// Direct DB update without cache invalidation still sees cached feed count (1 + 1 = 2)
		await env.DB.prepare("UPDATE feeds SET error_count = 0 WHERE id = 'f-err'").run();
		expect(await countActionableFeedHealth(env, 30)).toBe(2);

		// Invalidating cache (as PATCH /api/feeds/:id does) recomputes to 0 + 1 = 1
		await invalidateFeedHealthCountCache(env.DB);
		expect(await countActionableFeedHealth(env, 30)).toBe(1);
	});

	it("drops the 6 redundant write-amplifying indexes on articles (migration 0009)", async () => {
		const res = await env.DB.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'articles' AND sql IS NOT NULL",
		).all<{ name: string }>();
		const names = new Set((res.results ?? []).map((r) => r.name));
		for (const dropped of [
			"idx_articles_score100_pub",
			"idx_articles_score_pub",
			"idx_articles_ai_done_fetched",
			"idx_articles_l2_fetched",
			"idx_articles_title_translate_pending",
			"idx_articles_unread_decay_pub",
		]) {
			expect(names.has(dropped), `Expected ${dropped} to be dropped`).toBe(false);
		}
		expect(names.size).toBeLessThanOrEqual(18);
	});

	it("short-circuits non-retryable Workers AI 4006 daily quota errors in automatic enrichment without throwing", async () => {
		expect(
			isNonRetryableAiQuotaError(
				new Error("4006: you have used up your daily free allocation of 10,000 neurons, please upgrade"),
			),
		).toBe(true);
		expect(isNonRetryableAiQuotaError(new Error("3046: Request timeout"))).toBe(false);

		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO feeds (id, type, title, feed_url) VALUES ('f-q', 'rss', 'Quota Feed', 'https://quota.example.com/rss')",
			),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, ai_status)
				 VALUES ('a-q', 'f-q', 'g-q', 'https://quota.example.com/p1', 'Deep Systems Post', ?, ?, ?, 'pending')`,
			).bind(now, now, "Long enough article body ".repeat(40)),
			env.DB.prepare(
				"INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?), ('ai_min_words', '20', ?), ('ai_provider', 'workers-ai', ?)",
			).bind(now, now, now),
		]);

		const fakeEnv = {
			...env,
			AI: {
				run: async () => {
					throw new Error("4006: you have used up your daily free allocation of 10,000 neurons, please upgrade");
				},
			},
		} as unknown as Env;

		const result = await enrichArticleIfEligible(fakeEnv, "a-q");
		expect(result.skipped).toBe(true);
		if (result.skipped) {
			expect(result.reason).toBe("daily_limit");
		}
		const row = await env.DB.prepare("SELECT ai_status, ai_error FROM articles WHERE id = 'a-q'").first<{
			ai_status: string;
			ai_error: string | null;
		}>();
		expect(row?.ai_status).toBe("failed");
		expect(row?.ai_error).toContain("4006");
	});
});
