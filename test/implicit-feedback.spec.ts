import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import migration0001 from "../migrations/0001_init.sql?raw";
import migration0002 from "../migrations/0002_noise_reduction.sql?raw";
import migration0003 from "../migrations/0003_d1_query_indexes.sql?raw";
import migration0004 from "../migrations/0004_ai_enrichment_v2.sql?raw";
import migration0005 from "../migrations/0005_article_dedup.sql?raw";
import migration0006 from "../migrations/0006_reader_display_metadata.sql?raw";
import migration0007 from "../migrations/0007_implicit_feedback.sql?raw";
import migration0008 from "../migrations/0008_d1_read_optimization.sql?raw";
import migration0009 from "../migrations/0009_d1_write_optimization.sql?raw";
import { TelemetryBuffer } from "../src/react-app/lib/telemetry";
import type { ArticleSummary, FeedHealthResponse, TelemetryBatchItem } from "../src/shared/types";
import app from "../src/worker/app";
import { evolveInterestProfile, maybeRunWeeklyProfileDraft } from "../src/worker/services/ai";
import { computeFeedHealthMetrics, runLowScoreAutoDecay } from "../src/worker/services/maintenance";
import { updateAppSettings } from "../src/worker/services/settings";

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

async function resetDb(db: D1Database): Promise<void> {
	await db.batch([
		db.prepare("DELETE FROM dedup_exclusions"),
		db.prepare("DELETE FROM articles"),
		db.prepare("DELETE FROM feeds"),
		db.prepare("DELETE FROM folders"),
		db.prepare("DELETE FROM digests"),
		db.prepare("DELETE FROM filter_rules"),
		db.prepare("DELETE FROM settings"),
		db.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('auto_decay_enabled', 'true', unixepoch())",
		),
		db.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('auto_decay_hours', '72', unixepoch())",
		),
		db.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('auto_decay_max_score', '3', unixepoch())",
		),
		db.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('seen_decay_hours', '24', unixepoch())",
		),
		db.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('seen_4star_decay_hours', '72', unixepoch())",
		),
		db.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('profile_evolution_draft_json', '', unixepoch())",
		),
		db.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('profile_evolution_last_run_at', '0', unixepoch())",
		),
	]);
}

async function reqJson<T = unknown>(
	path: string,
	init?: RequestInit,
	envOverride?: Env,
): Promise<{ status: number; data: T }> {
	const ctx = createExecutionContext();
	const res = await app.fetch(new Request(`http://localhost${path}`, init), envOverride ?? env, ctx);
	await waitOnExecutionContext(ctx);
	const data = (await res.json()) as T;
	return { status: res.status, data };
}

async function insertFeed(
	id: string,
	overrides: { title?: string; tier?: "core" | "normal" | "filter" } = {},
): Promise<void> {
	const now = Math.floor(Date.now() / 1000);
	await env.DB.prepare(
		`INSERT INTO feeds (id, title, feed_url, tier, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	)
		.bind(id, overrides.title ?? `Feed ${id}`, `https://example.com/${id}.xml`, overrides.tier ?? "normal", now, now)
		.run();
}

async function insertArticle(opts: {
	id: string;
	feedId: string;
	title?: string;
	publishedAt?: number;
	aiScore?: number | null;
	aiStatus?: string;
	aiContentType?: string | null;
	wordCount?: number | null;
	isRead?: number;
	readAt?: number | null;
	readSource?: string | null;
	isStarred?: number;
	isBoosted?: number;
	isDisliked?: number;
	openedAt?: number | null;
	firstImpressedAt?: number | null;
	readDwellSec?: number;
	outboundClicked?: number;
	dedupClusterId?: string | null;
	canonicalArticleId?: string | null;
}): Promise<void> {
	const now = Math.floor(Date.now() / 1000);
	await env.DB.prepare(
		`INSERT INTO articles (
			id, feed_id, guid, url, title, published_at, fetched_at, excerpt,
			ai_score, ai_score_100, ai_status, ai_content_type, word_count,
			is_read, read_at, read_source, is_starred, is_boosted, is_disliked,
			opened_at, first_impressed_at, read_dwell_sec, outbound_clicked,
			dedup_cluster_id, canonical_article_id
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			opts.id,
			opts.feedId,
			`guid-${opts.id}`,
			`https://example.com/${opts.id}`,
			opts.title ?? `Article ${opts.id}`,
			opts.publishedAt ?? now,
			now,
			"Excerpt text",
			opts.aiScore === undefined ? 3 : opts.aiScore,
			opts.aiScore ? opts.aiScore * 20 : null,
			opts.aiStatus ?? "done",
			opts.aiContentType ?? "engineering",
			opts.wordCount === undefined ? 600 : opts.wordCount,
			opts.isRead ?? 0,
			opts.readAt ?? null,
			opts.readSource ?? null,
			opts.isStarred ?? 0,
			opts.isBoosted ?? 0,
			opts.isDisliked ?? 0,
			opts.openedAt ?? null,
			opts.firstImpressedAt ?? null,
			opts.readDwellSec ?? 0,
			opts.outboundClicked ?? 0,
			opts.dedupClusterId ?? null,
			opts.canonicalArticleId ?? null,
		)
		.run();
}

describe("Implicit Feedback, Exposure Decay & Backlog Control", () => {
	beforeAll(async () => {
		await applyAllMigrations(env.DB);
	});

	beforeEach(async () => {
		await resetDb(env.DB);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("ingests telemetry batches idempotently with monotonic MAX/MIN semantics and 50-item cap", async () => {
		await insertFeed("f1");
		await insertArticle({ id: "a1", feedId: "f1", firstImpressedAt: 1700000100, readDwellSec: 20 });
		await insertArticle({ id: "a2", feedId: "f1" });

		// First batch with duplicate articleId entries and older/newer timestamps
		const firstRes = await reqJson<{ ok: boolean; updated: number }>("/api/telemetry/batch", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				items: [
					{ articleId: "a1", impressedAt: 1700000200, dwellSec: 12, outboundClicked: false },
					{ articleId: "a1", impressedAt: 1700000300, dwellSec: 45, outboundClicked: true },
					{ articleId: "a2", impressedAt: 1700000500, dwellSec: 8 },
				],
			}),
		});
		expect(firstRes.status).toBe(200);
		expect(firstRes.data.updated).toBe(2);

		// Retry with lower dwellSec and false outboundClicked must NOT downgrade
		await reqJson("/api/telemetry/batch", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				items: [{ articleId: "a1", impressedAt: 1700000900, dwellSec: 5, outboundClicked: false }],
			}),
		});

		const row1 = await env.DB.prepare(
			"SELECT first_impressed_at, read_dwell_sec, outbound_clicked FROM articles WHERE id = 'a1'",
		).first<{ first_impressed_at: number; read_dwell_sec: number; outbound_clicked: number }>();
		expect(row1?.first_impressed_at).toBe(1700000100); // COALESCE preserves earliest
		expect(row1?.read_dwell_sec).toBe(45); // MAX preserved
		expect(row1?.outbound_clicked).toBe(1); // MAX preserved

		const row2 = await env.DB.prepare(
			"SELECT first_impressed_at, read_dwell_sec, outbound_clicked FROM articles WHERE id = 'a2'",
		).first<{ first_impressed_at: number; read_dwell_sec: number; outbound_clicked: number }>();
		expect(row2?.first_impressed_at).toBe(1700000500);
		expect(row2?.read_dwell_sec).toBe(8);
		expect(row2?.outbound_clicked).toBe(0);

		// 50-item cap enforcement
		const manyItems: TelemetryBatchItem[] = Array.from({ length: 65 }, (_, i) => ({
			articleId: `bulk-${i}`,
			impressedAt: 1700000000 + i,
		}));
		const capRes = await reqJson<{ ok: boolean; updated: number }>("/api/telemetry/batch", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ items: manyItems }),
		});
		expect(capRes.data.updated).toBe(50);
	});

	it("archives seen-and-skipped <=3★ and 4★ articles in runLowScoreAutoDecay while protecting 5★/starred/boosted/unseen 4★", async () => {
		const now = Math.floor(Date.now() / 1000);
		await insertFeed("f-norm", { tier: "normal" });
		await insertFeed("f-core", { tier: "core" });

		// Seen 26h ago, 3★ -> archived (auto_decay_seen) + sibling cascaded
		await insertArticle({
			id: "seen-3star",
			feedId: "f-norm",
			aiScore: 3,
			publishedAt: now - 30 * 3600,
			firstImpressedAt: now - 26 * 3600,
			dedupClusterId: "cl-seen-3",
		});
		await insertArticle({
			id: "seen-3star-dup",
			feedId: "f-core",
			aiScore: 3,
			publishedAt: now - 30 * 3600,
			dedupClusterId: "cl-seen-3",
			canonicalArticleId: "seen-3star",
		});
		// Seen 75h ago, 4★ -> archived (auto_decay_seen)
		await insertArticle({
			id: "seen-4star-old",
			feedId: "f-norm",
			aiScore: 4,
			publishedAt: now - 80 * 3600,
			firstImpressedAt: now - 75 * 3600,
		});
		// Seen 75h ago, 5★ -> NEVER archived
		await insertArticle({
			id: "seen-5star",
			feedId: "f-norm",
			aiScore: 5,
			publishedAt: now - 80 * 3600,
			firstImpressedAt: now - 75 * 3600,
		});
		// Unseen 90h ago, 4★ -> stays unread (protected when unseen)
		await insertArticle({
			id: "unseen-4star",
			feedId: "f-norm",
			aiScore: 4,
			publishedAt: now - 90 * 3600,
			firstImpressedAt: null,
		});
		// Starred 4★ seen 80h ago -> NEVER archived
		await insertArticle({
			id: "seen-4star-starred",
			feedId: "f-norm",
			aiScore: 4,
			isStarred: 1,
			publishedAt: now - 90 * 3600,
			firstImpressedAt: now - 80 * 3600,
		});
		// Boosted 3★ seen 40h ago -> NEVER archived
		await insertArticle({
			id: "seen-3star-boosted",
			feedId: "f-norm",
			aiScore: 3,
			isBoosted: 1,
			publishedAt: now - 50 * 3600,
			firstImpressedAt: now - 40 * 3600,
		});
		// Unseen 2★ 80h old -> TTL archived (auto_decay_ttl)
		await insertArticle({
			id: "unseen-2star-ttl",
			feedId: "f-norm",
			aiScore: 2,
			publishedAt: now - 80 * 3600,
			firstImpressedAt: null,
		});

		const res = await runLowScoreAutoDecay(env);
		expect(res.seenArchivedCount).toBe(2);
		expect(res.ttlArchivedCount).toBe(1);
		expect(res.archivedCount).toBe(3);

		const rows = await env.DB.prepare("SELECT id, is_read, read_source FROM articles").all<{
			id: string;
			is_read: number;
			read_source: string | null;
		}>();
		const byId = new Map(rows.results.map((r) => [r.id, r]));

		expect(byId.get("seen-3star")).toEqual({ id: "seen-3star", is_read: 1, read_source: "auto_decay_seen" });
		expect(byId.get("seen-3star-dup")).toEqual({
			id: "seen-3star-dup",
			is_read: 1,
			read_source: "auto_decay_seen",
		});
		expect(byId.get("seen-4star-old")).toEqual({
			id: "seen-4star-old",
			is_read: 1,
			read_source: "auto_decay_seen",
		});
		expect(byId.get("unseen-2star-ttl")).toEqual({
			id: "unseen-2star-ttl",
			is_read: 1,
			read_source: "auto_decay_ttl",
		});
		expect(byId.get("seen-5star")?.is_read).toBe(0);
		expect(byId.get("unseen-4star")?.is_read).toBe(0);
		expect(byId.get("seen-4star-starred")?.is_read).toBe(0);
		expect(byId.get("seen-3star-boosted")?.is_read).toBe(0);

		// Setting seen_4star_decay_hours = '0' protects newly tested seen 4★
		await updateAppSettings(env, { seen_4star_decay_hours: "0" });
		await insertArticle({
			id: "seen-4star-protected",
			feedId: "f-norm",
			aiScore: 4,
			publishedAt: now - 100 * 3600,
			firstImpressedAt: now - 90 * 3600,
		});
		const res2 = await runLowScoreAutoDecay(env);
		expect(res2.seenArchivedCount).toBe(0);
		const protectedRow = await env.DB.prepare("SELECT is_read FROM articles WHERE id = 'seen-4star-protected'").first<{
			is_read: number;
		}>();
		expect(protectedRow?.is_read).toBe(0);
	});

	it("supports catchup articleIds mark-all-read with dedup cascade and readSource/windowDays article filters", async () => {
		const now = Math.floor(Date.now() / 1000);
		await insertFeed("f1");
		await insertArticle({
			id: "c1",
			feedId: "f1",
			publishedAt: now - 3600,
			dedupClusterId: "cl-c1",
		});
		await insertArticle({
			id: "c1-dup",
			feedId: "f1",
			publishedAt: now - 3600,
			dedupClusterId: "cl-c1",
			canonicalArticleId: "c1",
		});
		await insertArticle({
			id: "c2",
			feedId: "f1",
			publishedAt: now - 5 * 86400, // outside 3d window
		});
		await insertArticle({
			id: "decayed-1",
			feedId: "f1",
			aiScore: 4,
			publishedAt: now - 4 * 86400,
			isRead: 1,
			readAt: now - 1200,
			readSource: "auto_decay_seen",
		});

		const catchupRes = await reqJson<{ ok: boolean; updated: number }>("/api/articles/mark-all-read", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ articleIds: ["c1"], readSource: "catchup" }),
		});
		expect(catchupRes.status).toBe(200);
		expect(catchupRes.data.updated).toBe(2);

		const c1Dup = await env.DB.prepare("SELECT is_read, read_source FROM articles WHERE id = 'c1-dup'").first<{
			is_read: number;
			read_source: string | null;
		}>();
		expect(c1Dup).toEqual({ is_read: 1, read_source: "catchup" });

		// readSource=auto_decay returns auto-archived items even if unreadOnly=true
		const archivedRes = await reqJson<{ articles: ArticleSummary[] }>(
			"/api/articles?view=high-score&unreadOnly=true&readSource=auto_decay",
		);
		expect(archivedRes.data.articles.map((a) => a.id)).toEqual(["decayed-1"]);

		// windowDays=3 filters out older articles
		const windowRes = await reqJson<{ articles: ArticleSummary[] }>("/api/articles?view=all&windowDays=3");
		expect(windowRes.data.articles.map((a) => a.id)).toEqual(["c1"]);
	});

	it("evaluates exposure-conditioned feed health without requiring disliked>=1 and surfaces counts/draft", async () => {
		const now = Math.floor(Date.now() / 1000);
		// Unit test for computeFeedHealthMetrics: zero dislikes, 20 exposed, 0 opened -> suggest_filter
		const filterMetric = computeFeedHealthMetrics({
			tier: "normal",
			is_paused: 0,
			error_count: 0,
			article_count: 20,
			scored_count: 20,
			high_score_count: 15,
			avg_score: 4.0,
			opened_count: 0,
			exposed_count: 20,
			engaged_count: 0,
			starred_count: 0,
			disliked_count: 0,
			muted_count: 0,
		});
		expect(filterMetric.recommendation).toBe("suggest_filter");
		expect(filterMetric.exposure_open_rate).toBe(0);

		// Core tier never auto-triggers suggest_unsubscribe on zero opens alone
		const coreMetric = computeFeedHealthMetrics({
			tier: "core",
			is_paused: 0,
			error_count: 0,
			article_count: 35,
			scored_count: 35,
			high_score_count: 20,
			avg_score: 3.8,
			opened_count: 0,
			exposed_count: 35,
			engaged_count: 0,
			starred_count: 0,
			disliked_count: 0,
			muted_count: 0,
		});
		expect(coreMetric.recommendation).toBe("suggest_filter");

		// Integration check: /api/feeds/health + /api/feeds counts
		await insertFeed("noisy-norm", { title: "Noisy Normal", tier: "normal" });
		for (let i = 0; i < 16; i++) {
			await insertArticle({
				id: `n-${i}`,
				feedId: "noisy-norm",
				aiScore: 4,
				publishedAt: now - 86400,
				firstImpressedAt: now - 3600,
			});
		}
		await insertArticle({
			id: "archived-recent",
			feedId: "noisy-norm",
			aiScore: 3,
			publishedAt: now - 2 * 86400,
			isRead: 1,
			readAt: now - 1000,
			readSource: "auto_decay_seen",
		});

		const draftPayload = {
			suggested_interest_topics: "Rust, Workers",
			suggested_avoid_topics: "Crypto",
			reasoning: "Recent skips suggest avoiding crypto.",
			positive_count: 6,
			negative_count: 7,
			generated_at: now,
		};
		await env.DB.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('profile_evolution_draft_json', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		)
			.bind(JSON.stringify(draftPayload), now)
			.run();

		const healthRes = await reqJson<FeedHealthResponse>("/api/feeds/health?days=30");
		expect(healthRes.data.summary.suggest_filter_count).toBe(1);
		expect(healthRes.data.feeds[0].exposed_count).toBe(16);
		expect(healthRes.data.feeds[0].exposure_open_rate).toBe(0);
		expect(healthRes.data.profile_draft?.suggested_interest_topics).toBe("Rust, Workers");

		const feedsRes = await reqJson<{
			counts: { health_action_count?: number; auto_archived_recent_count?: number };
		}>("/api/feeds");
		// 1 suggest_filter feed + 1 profile_draft = 2
		expect(feedsRes.data.counts.health_action_count).toBe(2);
		expect(feedsRes.data.counts.auto_archived_recent_count).toBe(1);
	});

	it("runs contrastive evolveInterestProfile with implicit signals, excludes news/release, and clears drafts", async () => {
		const now = Math.floor(Date.now() / 1000);
		await insertFeed("f1", { title: "Tech Blog" });

		// Deep-read & outbound positives
		for (let i = 0; i < 5; i++) {
			await insertArticle({
				id: `pos-${i}`,
				feedId: "f1",
				title: `Deep Rust Systems ${i}`,
				openedAt: now - 3600,
				readDwellSec: 40,
				outboundClicked: i === 0 ? 1 : 0,
			});
		}
		// Quick-bounce negative
		await insertArticle({
			id: "neg-bounce",
			feedId: "f1",
			title: "Clickbait Benchmark Drama",
			openedAt: now - 3600,
			readDwellSec: 3,
			wordCount: 500,
		});
		// Seen-skipped 4★ longform negative (included)
		await insertArticle({
			id: "neg-long",
			feedId: "f1",
			title: "Web3 Tokenomics Deep Dive",
			aiScore: 4,
			aiContentType: "opinion",
			wordCount: 900,
			firstImpressedAt: now - 30 * 3600,
			openedAt: null,
		});
		// Seen-skipped 4★ news item (MUST be excluded as TL;DR-satisfied!)
		await insertArticle({
			id: "skip-news-ignored",
			feedId: "f1",
			title: "SQLite 3.50.0 Released",
			aiScore: 4,
			aiContentType: "news",
			wordCount: 450,
			firstImpressedAt: now - 30 * 3600,
			openedAt: null,
		});

		let capturedUserPrompt = "";
		const mockEnv: Env = {
			...env,
			AI: {
				run: vi.fn().mockImplementation(async (_model: string, input: { messages: Array<{ role: string; content: string }> }) => {
					capturedUserPrompt = input.messages.find((m) => m.role === "user")?.content ?? "";
					return {
						response: JSON.stringify({
							suggested_interest_topics: "Rust, Systems",
							suggested_avoid_topics: "Web3 Tokenomics",
							reasoning: "Deeply read Rust systems, skipped Web3 long-form.",
						}),
					};
				}),
			} as unknown as Env["AI"],
		};

		const suggestion = await evolveInterestProfile(mockEnv);
		expect(suggestion.positive_count).toBe(5);
		expect(suggestion.negative_count).toBe(2);
		expect(suggestion.implicit_positive_count).toBe(5);
		expect(suggestion.implicit_negative_count).toBe(2);
		expect(capturedUserPrompt).toContain("[精读]");
		expect(capturedUserPrompt).toContain("[秒退]");
		expect(capturedUserPrompt).toContain("[曝光跳过4★长文]");
		expect(capturedUserPrompt).not.toContain("SQLite 3.50.0 Released");

		// Add 3 more negatives to reach weekly draft threshold (>=5 pos, >=5 neg)
		for (let i = 0; i < 3; i++) {
			await insertArticle({
				id: `neg-extra-${i}`,
				feedId: "f1",
				title: `Extra Skipped Topic ${i}`,
				aiScore: 4,
				aiContentType: "engineering",
				wordCount: 600,
				firstImpressedAt: now - 30 * 3600,
			});
		}

		const draftRun = await maybeRunWeeklyProfileDraft(mockEnv);
		expect(draftRun.ran).toBe(true);
		const storedDraft = await env.DB.prepare(
			"SELECT value FROM settings WHERE key = 'profile_evolution_draft_json'",
		).first<{ value: string }>();
		expect(storedDraft?.value).toContain("Rust, Systems");

		// Dismiss clears draft
		const dismissRes = await reqJson<{ ok: boolean }>("/api/profile/draft/dismiss", { method: "POST" });
		expect(dismissRes.data.ok).toBe(true);
		const cleared = await env.DB.prepare(
			"SELECT value FROM settings WHERE key = 'profile_evolution_draft_json'",
		).first<{ value: string }>();
		expect(cleared?.value).toBe("");

		// Saving interest_topics via PATCH /api/settings also clears any pending draft
		await env.DB.prepare(
			"UPDATE settings SET value = '{\"reasoning\":\"x\",\"generated_at\":1}' WHERE key = 'profile_evolution_draft_json'",
		).run();
		await reqJson("/api/settings", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ interest_topics: "Systems" }),
		});
		const clearedBySettings = await env.DB.prepare(
			"SELECT value FROM settings WHERE key = 'profile_evolution_draft_json'",
		).first<{ value: string }>();
		expect(clearedBySettings?.value).toBe("");
	});

	it("TelemetryBuffer deduplicates session impressions, keeps MAX dwell, and restores failed flushes", async () => {
		const sent: TelemetryBatchItem[][] = [];
		let shouldFail = true;
		const buffer = new TelemetryBuffer(async (items) => {
			if (shouldFail) throw new Error("network error");
			sent.push(items);
		});

		buffer.recordImpression("a1", 100);
		buffer.recordImpression("a1", 200); // ignored in same session
		buffer.recordDwell("a1", 10);
		buffer.recordDwell("a1", 35);
		buffer.recordDwell("a1", 5);
		buffer.recordOutboundClick("a1");

		expect(buffer.getPendingSize()).toBe(1);
		await buffer.flush(false);
		// Failed flush restores item and allows newer updates to merge cleanly
		expect(buffer.getPendingSize()).toBe(1);
		buffer.recordDwell("a1", 50);

		shouldFail = false;
		await buffer.flush(false);
		expect(buffer.getPendingSize()).toBe(0);
		expect(sent).toEqual([[{ articleId: "a1", impressedAt: 100, dwellSec: 50, outboundClicked: true }]]);
	});
});
