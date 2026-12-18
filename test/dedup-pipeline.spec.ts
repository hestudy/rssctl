import { env } from "cloudflare:test";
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
import type { Feed } from "../src/shared/types";
import { enrichArticleIfEligible, generateDailyDigest } from "../src/worker/services/ai";
import { computeArticleFingerprint } from "../src/worker/services/dedup";
import { ingestNewsletterEmail } from "../src/worker/services/email-ingest";
import { getFeedHealthReport, runLowScoreAutoDecay } from "../src/worker/services/maintenance";
import { parseFeedText, refreshDueFeeds, refreshFeed, refreshFeedsBatch } from "../src/worker/services/rss-fetcher";
import { updateAppSettings } from "../src/worker/services/settings";
import { runArticlePipeline } from "../src/worker/workflows/article-pipeline";

/** Splits SQL migration text into executable statements while preserving BEGIN...END trigger blocks. */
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
	for (const sql of [migration0001, migration0002, migration0003, migration0004, migration0005, migration0006, migration0007, migration0008, migration0009]) {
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
		db.prepare("DELETE FROM digests"),
		db.prepare("DELETE FROM filter_rules"),
	]);
	await updateAppSettings(env, {
		ai_enabled: "true",
		batch_title_translate: "false",
		dedup_enabled: "true",
		dedup_sensitivity: "balanced",
		dedup_window_hours: "72",
		dedup_keep_aggregator_links: "true",
		dedup_semantic_enabled: "false",
		dedup_llm_tiebreaker_enabled: "false",
		auto_decay_enabled: "true",
		auto_decay_hours: "72",
		auto_decay_max_score: "3",
	});
}

function makeMockEnv(overrides: Partial<Env> = {}): {
	testEnv: Env;
	workflowCalls: Array<{ id: string; params: unknown }>;
} {
	const workflowCalls: Array<{ id: string; params: unknown }> = [];
	const mockPipeline = {
		create: vi.fn(async (opts: { id: string; params: unknown }) => {
			workflowCalls.push(opts);
			return { id: opts.id };
		}),
	} as unknown as Env["ARTICLE_PIPELINE"];

	const testEnv = {
		...env,
		ARTICLE_PIPELINE: mockPipeline,
		...overrides,
	} as Env;

	return { testEnv, workflowCalls };
}

beforeAll(async () => {
	await applyAllMigrations(env.DB);
});

beforeEach(async () => {
	await resetDb(env.DB);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Dedup Pipeline Integration (Stage 2A)", () => {
	it("parses RSS <comments> and Atom rel='replies' into commentsUrl", () => {
		const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0">
				<channel>
					<title>HN Front</title>
					<link>https://news.ycombinator.com/</link>
					<item>
						<guid>hn-42</guid>
						<title>Cloudflare D1 Deep Dive</title>
						<link>https://blog.cloudflare.com/d1-deep-dive?utm_source=hn</link>
						<comments>https://news.ycombinator.com/item?id=424242</comments>
						<description><![CDATA[<p>Great architecture write-up on SQLite at the edge.</p>]]></description>
					</item>
				</channel>
			</rss>`;
		const rssParsed = parseFeedText(rssXml, "https://hnrss.org/frontpage");
		expect(rssParsed.items[0].commentsUrl).toBe("https://news.ycombinator.com/item?id=424242");

		const atomXml = `<?xml version="1.0" encoding="utf-8"?>
			<feed xmlns="http://www.w3.org/2005/Atom">
				<title>V2EX</title>
				<link href="https://www.v2ex.com/" rel="alternate" />
				<entry>
					<id>tag:v2ex.com,2026:/t/999001</id>
					<title>Workers 架构讨论</title>
					<link href="https://example.org/post-1" rel="alternate" />
					<link href="https://www.v2ex.com/t/999001" rel="replies" />
					<summary>讨论帖</summary>
				</entry>
			</feed>`;
		const atomParsed = parseFeedText(atomXml, "https://www.v2ex.com/index.xml");
		expect(atomParsed.items[0].commentsUrl).toBe("https://www.v2ex.com/t/999001");
	});

	it("deduplicates overlapping feeds intra-tick in 3-stage refreshDueFeeds and skips duplicate Workflows", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, fulltext_mode, ai_summary_enabled, next_fetch_at, source_role)
				 VALUES ('feed-orig', 'rss', 'Origin Blog', 'https://origin.example.com/rss.xml', 'https://origin.example.com', 'core', 'auto', 1, ?, 'original')`,
			).bind(now - 60),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, fulltext_mode, ai_summary_enabled, next_fetch_at, source_role)
				 VALUES ('feed-agg', 'rss', 'Tech Aggregator', 'https://plink.anyfeeder.com/tech-agg', 'https://plink.anyfeeder.com', 'normal', 'auto', 1, ?, 'aggregator')`,
			).bind(now - 60),
		]);

		const bodyParagraph =
			"Cloudflare Workers and D1 bring globally distributed SQLite closer to end users with predictable latency and low operational overhead across edge locations worldwide. ".repeat(
				3,
			);

		const origXml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0"><channel>
				<title>Origin Blog</title>
				<link>https://origin.example.com/</link>
				<item>
					<guid>orig-post-1</guid>
					<title>Building Edge RSS Deduplication on Cloudflare D1</title>
					<link>https://origin.example.com/posts/edge-dedup</link>
					<pubDate>${new Date(now * 1000).toUTCString()}</pubDate>
					<description><![CDATA[<p>${bodyParagraph}</p>]]></description>
				</item>
			</channel></rss>`;

		const aggXml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0"><channel>
				<title>Tech Aggregator</title>
				<link>https://plink.anyfeeder.com/</link>
				<item>
					<guid>agg-post-999</guid>
					<title>Building Edge RSS Deduplication on Cloudflare D1</title>
					<link>http://www.origin.example.com/posts/edge-dedup/?utm_source=rss&amp;ref=agg</link>
					<comments>https://news.ycombinator.com/item?id=888111</comments>
					<pubDate>${new Date((now + 10) * 1000).toUTCString()}</pubDate>
					<description><![CDATA[<p>Short aggregator summary snippet.</p>]]></description>
				</item>
			</channel></rss>`;

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("origin.example.com/rss.xml")) {
				return new Response(origXml, { status: 200, headers: { "content-type": "application/xml" } });
			}
			if (url.includes("plink.anyfeeder.com/tech-agg")) {
				return new Response(aggXml, { status: 200, headers: { "content-type": "application/xml" } });
			}
			return new Response("Not Found", { status: 404 });
		});

		const { testEnv, workflowCalls } = makeMockEnv();
		const results = await refreshDueFeeds(testEnv, 12);

		expect(results).toHaveLength(2);
		expect(results.every((r) => r.status === "updated")).toBe(true);

		const { results: rows } = await env.DB.prepare(
			`SELECT id, feed_id, canonical_article_id, dedup_cluster_id, dedup_state, dedup_sibling_count,
			        dedup_match_reason, ai_status, semantic_state, content_r2_key, comments_url
			 FROM articles ORDER BY feed_id ASC`,
		).all<{
			id: string;
			feed_id: string;
			canonical_article_id: string | null;
			dedup_cluster_id: string | null;
			dedup_state: string;
			dedup_sibling_count: number;
			dedup_match_reason: string | null;
			ai_status: string;
			semantic_state: number;
			content_r2_key: string | null;
			comments_url: string | null;
		}>();

		expect(rows).toHaveLength(2);
		const origRow = rows.find((r) => r.feed_id === "feed-orig")!;
		const aggRow = rows.find((r) => r.feed_id === "feed-agg")!;

		// Original source wins as canonical; aggregator is folded as duplicate
		expect(origRow.canonical_article_id).toBeNull();
		expect(origRow.dedup_state).toBe("canonical");
		expect(origRow.dedup_sibling_count).toBe(1);
		expect(origRow.dedup_cluster_id).toBeTruthy();
		expect(origRow.content_r2_key).toBeTruthy();
		expect(origRow.ai_status).toBe("pending");

		expect(aggRow.canonical_article_id).toBe(origRow.id);
		expect(aggRow.dedup_cluster_id).toBe(origRow.dedup_cluster_id);
		expect(aggRow.dedup_state).toBe("duplicate");
		expect(aggRow.dedup_match_reason).toBe("exact_url");
		expect(aggRow.ai_status).toBe("skipped");
		expect(aggRow.semantic_state).toBe(2);
		expect(aggRow.content_r2_key).toBeNull(); // skipR2Put saved R2 write for shorter exact_url duplicate
		expect(aggRow.comments_url).toBe("https://news.ycombinator.com/item?id=888111");

		// Workflow enqueued ONLY for surviving canonical
		expect(workflowCalls).toHaveLength(1);
		expect(workflowCalls[0].params).toMatchObject({ articleId: origRow.id, feedId: "feed-orig" });
	});

	it("folds Stage B.5 semantic duplicates before Stage C enqueues Workflows", async () => {
		const now = Math.floor(Date.now() / 1000);
		await updateAppSettings(env, { dedup_semantic_enabled: "true" });

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, fulltext_mode, ai_summary_enabled, next_fetch_at, source_role)
				 VALUES ('feed-s1', 'rss', 'Source One', 'https://s1.example.com/rss.xml', 'https://s1.example.com', 'core', 'auto', 1, ?, 'original')`,
			).bind(now - 60),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, fulltext_mode, ai_summary_enabled, next_fetch_at, source_role)
				 VALUES ('feed-s2', 'rss', 'Source Two', 'https://s2.example.com/rss.xml', 'https://s2.example.com', 'normal', 'auto', 1, ?, 'aggregator')`,
			).bind(now - 60),
		]);

		const xml1 = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0"><channel><title>Source One</title><link>https://s1.example.com</link>
				<item>
					<guid>s1-1</guid>
					<title>OpenAI launches new reasoning engine for software developers</title>
					<link>https://s1.example.com/launch-reasoning</link>
					<pubDate>${new Date(now * 1000).toUTCString()}</pubDate>
					<description><![CDATA[<p>Detailed engineering breakdown of the newly released reasoning engine for code synthesis and debugging workflows.</p>]]></description>
				</item>
			</channel></rss>`;

		const xml2 = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0"><channel><title>Source Two</title><link>https://s2.example.com</link>
				<item>
					<guid>s2-1</guid>
					<title>Developer coding assistant receives major reasoning architecture upgrade</title>
					<link>https://s2.example.com/coding-assistant-upgrade</link>
					<pubDate>${new Date((now + 5) * 1000).toUTCString()}</pubDate>
					<description><![CDATA[<p>Coverage of the reasoning upgrade aimed at programmers building complex applications.</p>]]></description>
				</item>
			</channel></rss>`;

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("s1.example.com")) return new Response(xml1, { status: 200 });
			if (url.includes("s2.example.com")) return new Response(xml2, { status: 200 });
			return new Response("Not Found", { status: 404 });
		});

		// Return near-identical unit vectors for both articles -> in-batch cosine >= 0.90
		const mockAi = {
			run: vi.fn(async () => ({
				data: [
					[1, 0, 0, 0],
					[0.99, 0.14, 0, 0],
				],
			})),
		} as unknown as Env["AI"];

		const mockVectorize = {
			query: vi.fn(async () => ({ matches: [] })),
			upsert: vi.fn(async () => ({ mutationId: "m1" })),
			deleteByIds: vi.fn(async () => ({ mutationId: "m2" })),
		} as unknown as Env["VECTORIZE"];

		const { testEnv, workflowCalls } = makeMockEnv({ AI: mockAi, VECTORIZE: mockVectorize });
		await refreshDueFeeds(testEnv, 12);

		const { results: rows } = await env.DB.prepare(
			"SELECT id, feed_id, canonical_article_id, dedup_match_reason, ai_status FROM articles",
		).all<{
			id: string;
			feed_id: string;
			canonical_article_id: string | null;
			dedup_match_reason: string | null;
			ai_status: string;
		}>();

		const s1 = rows.find((r) => r.feed_id === "feed-s1")!;
		const s2 = rows.find((r) => r.feed_id === "feed-s2")!;
		expect(s1.canonical_article_id).toBeNull();
		expect(s2.canonical_article_id).toBe(s1.id);
		expect(s2.dedup_match_reason).toBe("semantic");
		expect(s2.ai_status).toBe("skipped");

		// Stage C saw s2 was folded by Stage B.5 and enqueued Workflow ONLY for s1!
		expect(workflowCalls).toHaveLength(1);
		expect(workflowCalls[0].params).toMatchObject({ articleId: s1.id });
	});

	it("rechecks canonical link after fulltext extraction and short-circuits AI/Workflow on duplicate", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, fulltext_mode, ai_summary_enabled, source_role)
				 VALUES ('feed-a', 'rss', 'Origin', 'https://origin.dev/rss', 'https://origin.dev', 'core', 'auto', 1, 'original')`,
			),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, fulltext_mode, ai_summary_enabled, source_role)
				 VALUES ('feed-b', 'rss', 'Proxy', 'https://plink.anyfeeder.com/proxy', 'https://plink.anyfeeder.com', 'normal', 'always', 1, 'aggregator')`,
			),
		]);

		const canonicalUrl = "https://origin.dev/articles/sqlite-internals";
		const fpA = await computeArticleFingerprint({
			url: canonicalUrl,
			title: "SQLite Internals on Edge",
			contentHtml: "<p>Full original article body about SQLite B-tree pages and WAL checkpoints.</p>",
		});

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt,
					fulltext_status, ai_status, canonical_url, canonical_url_hash, dedup_state
				) VALUES (
					'art-a', 'feed-a', 'g-a', ?, 'SQLite Internals on Edge', ?, ?,
					'Full original article body about SQLite B-tree pages and WAL checkpoints.',
					'fetched', 'done', ?, ?, 'none'
				)`,
			).bind(canonicalUrl, now - 3600, now - 3600, fpA.canonicalUrl, fpA.canonicalUrlHash),
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt,
					fulltext_status, ai_status, dedup_state
				) VALUES (
					'art-b', 'feed-b', 'g-b', 'https://plink.anyfeeder.com/r/abc', 'Proxy Snippet Title', ?, ?,
					'Tiny snippet...', 'rss', 'pending', 'none'
				)`,
			).bind(now, now),
		]);

		const longParagraph =
			"SQLite uses a B-tree storage engine with write-ahead logging to provide fast transactional reads and writes at the edge. ".repeat(
				8,
			);
		const fetchedHtml = `<!DOCTYPE html><html><head>
			<title>SQLite Internals on Edge</title>
			<link rel="canonical" href="${canonicalUrl}" />
		</head><body><article><h1>SQLite Internals on Edge</h1><p>${longParagraph}</p></article></body></html>`;

		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(fetchedHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
		);

		// 1) In-workflow short-circuit: art-b starts unfolded -> check-policy -> extract-fulltext folds it ->
		//    Workflow returns immediately BEFORE ai-summarize, mirror-images, and auto-translate (0 extra steps!)
		const aiSpy = vi.fn();
		const { testEnv } = makeMockEnv({ AI: { run: aiSpy } as unknown as Env["AI"] });

		const executedStepsFirst: string[] = [];
		const fakeStepFirst = {
			do: async (name: string, optsOrFn: unknown, maybeFn?: unknown) => {
				executedStepsFirst.push(name);
				const fn = (typeof optsOrFn === "function" ? optsOrFn : maybeFn) as () => Promise<unknown>;
				return fn();
			},
		};
		await runArticlePipeline(testEnv, { articleId: "art-b", feedId: "feed-b" }, fakeStepFirst as never);
		expect(executedStepsFirst).toEqual(["check-policy", "extract-fulltext"]);
		expect(aiSpy).not.toHaveBeenCalled();

		// Confirm art-b was folded into art-a by extract-fulltext's tail recheck
		const foldedRow = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, dedup_match_reason, fulltext_status FROM articles WHERE id = 'art-b'",
		).first<{
			canonical_article_id: string | null;
			dedup_state: string;
			dedup_match_reason: string | null;
			fulltext_status: string;
		}>();
		expect(foldedRow?.canonical_article_id).toBe("art-a");
		expect(foldedRow?.dedup_state).toBe("duplicate");
		expect(foldedRow?.dedup_match_reason).toBe("canonical_link");
		expect(foldedRow?.fulltext_status).toBe("fetched");

		// 2) Guard at top of enrichArticleIfEligible immediately skips duplicate without calling LLM
		const aiRes = await enrichArticleIfEligible(testEnv, "art-b");
		expect(aiRes).toEqual({ skipped: true, reason: "duplicate" });
		expect(aiSpy).not.toHaveBeenCalled();

		// 3) Re-running workflow on an already-folded duplicate short-circuits right after check-policy
		const executedStepsSecond: string[] = [];
		const fakeStepSecond = {
			do: async (name: string, optsOrFn: unknown, maybeFn?: unknown) => {
				executedStepsSecond.push(name);
				const fn = (typeof optsOrFn === "function" ? optsOrFn : maybeFn) as () => Promise<unknown>;
				return fn();
			},
		};
		await runArticlePipeline(testEnv, { articleId: "art-b", feedId: "feed-b" }, fakeStepSecond as never);
		expect(executedStepsSecond).toEqual(["check-policy"]);
	});

	it("cascades auto-decay across dedup_cluster_id and skips clusters with starred or boosted siblings", async () => {
		const now = Math.floor(Date.now() / 1000);
		const oldTs = now - 100 * 3600; // older than 72h default decay window

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, tier) VALUES ('f1', 'rss', 'F1', 'https://f1.test/rss', 'normal')`,
			),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, tier) VALUES ('f2', 'rss', 'F2', 'https://f2.test/rss', 'normal')`,
			),
			// Cluster 1: low-score canonical + unread duplicate -> BOTH should decay to is_read = 1
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, ai_status, is_read, dedup_cluster_id, canonical_article_id, dedup_state, dedup_sibling_count)
				 VALUES ('c1-canon', 'f1', 'g1', 'Old Low Score', ?, ?, 2, 'done', 0, 'cluster-1', NULL, 'canonical', 1)`,
			).bind(oldTs, oldTs),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, ai_status, is_read, dedup_cluster_id, canonical_article_id, dedup_state)
				 VALUES ('c1-dup', 'f2', 'g2', 'Old Low Score Dup', ?, ?, NULL, 'skipped', 0, 'cluster-1', 'c1-canon', 'duplicate')`,
			).bind(oldTs, oldTs),
			// Cluster 2: low-score canonical, BUT sibling is starred -> ENTIRE cluster must be skipped
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, ai_status, is_read, dedup_cluster_id, canonical_article_id, dedup_state, dedup_sibling_count)
				 VALUES ('c2-canon', 'f1', 'g3', 'Protected By Star', ?, ?, 2, 'done', 0, 'cluster-2', NULL, 'canonical', 1)`,
			).bind(oldTs, oldTs),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, ai_status, is_read, is_starred, dedup_cluster_id, canonical_article_id, dedup_state)
				 VALUES ('c2-dup', 'f2', 'g4', 'Protected Sibling', ?, ?, NULL, 'skipped', 0, 1, 'cluster-2', 'c2-canon', 'duplicate')`,
			).bind(oldTs, oldTs),
		]);

		const decay = await runLowScoreAutoDecay(env, { force: true });
		expect(decay.archivedCount).toBe(1);

		const { results: states } = await env.DB.prepare(
			"SELECT id, is_read FROM articles ORDER BY id ASC",
		).all<{ id: string; is_read: number }>();
		const byId = new Map(states.map((r) => [r.id, r.is_read]));

		expect(byId.get("c1-canon")).toBe(1);
		expect(byId.get("c1-dup")).toBe(1); // cascaded!
		expect(byId.get("c2-canon")).toBe(0); // protected by starred sibling!
		expect(byId.get("c2-dup")).toBe(0);
	});

	it("computes Feed Health duplicate_count, duplicate_rate, and canonical-only unread_count", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, tier) VALUES ('f-orig', 'rss', 'Original', 'https://orig.test/rss', 'core')`,
			),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, tier) VALUES ('f-repost', 'rss', 'Reposter', 'https://repost.test/rss', 'normal')`,
			),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, is_read, dedup_state)
				 VALUES ('o1', 'f-orig', 'o1', 'Orig 1', ?, ?, 0, 'canonical')`,
			).bind(now - 100, now - 100),
			// Reposter has 4 articles: 1 unique unread canonical + 3 unread folded duplicates -> duplicate_rate = 0.75, unread_count = 1
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, is_read, canonical_article_id, dedup_state)
				 VALUES ('r1', 'f-repost', 'r1', 'Unique Repost', ?, ?, 0, NULL, 'none')`,
			).bind(now - 90, now - 90),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, is_read, canonical_article_id, dedup_state)
				 VALUES ('r2', 'f-repost', 'r2', 'Dup 1', ?, ?, 0, 'o1', 'duplicate')`,
			).bind(now - 80, now - 80),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, is_read, canonical_article_id, dedup_state)
				 VALUES ('r3', 'f-repost', 'r3', 'Dup 2', ?, ?, 0, 'o1', 'duplicate')`,
			).bind(now - 70, now - 70),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, is_read, canonical_article_id, dedup_state)
				 VALUES ('r4', 'f-repost', 'r4', 'Dup 3', ?, ?, 0, 'o1', 'duplicate')`,
			).bind(now - 60, now - 60),
		]);

		const report = await getFeedHealthReport(env, 30);
		const reposter = report.feeds.find((f) => f.feed_id === "f-repost")!;
		expect(reposter.article_count).toBe(4);
		expect(reposter.duplicate_count).toBe(3);
		expect(reposter.duplicate_rate).toBe(0.75);
		expect(reposter.unread_count).toBe(1);
	});

	it("deduplicates newsletter email ingest on exact canonical URL and skips Workflow", async () => {
		const now = Math.floor(Date.now() / 1000);
		const webUrl = "https://blog.example.com/issue-42";
		const fp = await computeArticleFingerprint({
			url: webUrl,
			title: "Issue 42: Edge Databases",
			contentHtml: "<p>Original blog post about edge databases.</p>",
		});

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, source_role)
				 VALUES ('f-blog', 'rss', 'Example Blog', 'https://blog.example.com/rss', 'https://blog.example.com', 'core', 'original')`,
			),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, canonical_url, canonical_url_hash, dedup_state)
				 VALUES ('blog-1', 'f-blog', 'b1', ?, 'Issue 42: Edge Databases', ?, ?, 'Original blog post about edge databases.', ?, ?, 'none')`,
			).bind(webUrl, now - 600, now - 600, fp.canonicalUrl, fp.canonicalUrlHash),
		]);

		const rawEmail = [
			"From: Example Newsletter <news@example.com>",
			"To: news@yourdomain.com",
			"Subject: Issue 42: Edge Databases",
			`Date: ${new Date(now * 1000).toUTCString()}`,
			"Message-ID: <issue-42@example.com>",
			"MIME-Version: 1.0",
			"Content-Type: text/html; charset=UTF-8",
			"",
			`<p><a href="${webUrl}?utm_source=email">View in browser</a></p><p>Short newsletter copy.</p>`,
		].join("\r\n");

		const { testEnv, workflowCalls } = makeMockEnv();
		const res = await ingestNewsletterEmail(testEnv, new TextEncoder().encode(rawEmail).buffer as ArrayBuffer);

		const emailRow = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, dedup_match_reason, ai_status FROM articles WHERE id = ?",
		)
			.bind(res.articleId)
			.first<{
				canonical_article_id: string | null;
				dedup_state: string;
				dedup_match_reason: string | null;
				ai_status: string;
			}>();

		expect(emailRow?.canonical_article_id).toBe("blog-1");
		expect(emailRow?.dedup_state).toBe("duplicate");
		expect(emailRow?.dedup_match_reason).toBe("exact_url");
		expect(emailRow?.ai_status).toBe("skipped");
		expect(workflowCalls).toHaveLength(0);
	});

	it("filters Digest candidates to canonicals and seeds merged_siblings from dedup_cluster_id", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, tier) VALUES ('f-d1', 'rss', 'Primary Tech', 'https://d1.test/rss', 'core')`,
			),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, tier) VALUES ('f-d2', 'rss', 'Mirror Tech', 'https://d2.test/rss', 'normal')`,
			),
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt,
					ai_tldr, ai_score, ai_score_100, ai_status, dedup_cluster_id, canonical_article_id, dedup_state, dedup_sibling_count
				) VALUES (
					'dig-canon', 'f-d1', 'dc1', 'https://d1.test/p1', 'Cloudflare Workers New Runtime', ?, ?,
					'Runtime improvements', 'Workers runtime reduces cold starts by 40%.', 5, 90, 'done',
					'dig-cluster-1', NULL, 'canonical', 1
				)`,
			).bind(now - 300, now - 300),
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt,
					ai_tldr, ai_score, ai_score_100, ai_status, dedup_cluster_id, canonical_article_id, dedup_state
				) VALUES (
					'dig-dup', 'f-d2', 'dd1', 'https://d2.test/p1', 'Cloudflare Workers New Runtime Mirror', ?, ?,
					'Mirror snippet', 'Mirror TLDR', 5, 88, 'done',
					'dig-cluster-1', 'dig-canon', 'duplicate'
				)`,
			).bind(now - 200, now - 200),
		]);

		// Force fallback renderer (AI throws) so we deterministically verify digest article selection & cluster sibling seeding
		const { testEnv } = makeMockEnv({
			AI: { run: vi.fn(async () => { throw new Error("mock fallback"); }) } as unknown as Env["AI"],
		});

		const digest = await generateDailyDigest(testEnv, { window_hours: 24, min_score: 4 });
		// Only the canonical item is curated (duplicate is NOT emitted as a second digest item)
		expect(digest.article_count).toBe(1);
		expect(digest.article_ids).toEqual(["dig-canon"]);
		expect(digest.content_json?.must_reads).toHaveLength(1);
		expect(digest.content_json?.must_reads[0].article_id).toBe("dig-canon");
	});

	it("promotes a late-arriving higher-quality canonical in single-feed refreshFeed", async () => {
		const now = Math.floor(Date.now() / 1000);
		const articleUrl = "https://author.dev/posts/deep-guide";
		const fpOld = await computeArticleFingerprint({
			url: articleUrl,
			title: "Deep Guide to Distributed Consensus",
			contentHtml: "<p>Tiny aggregator blurb.</p>",
		});

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, source_role)
				 VALUES ('f-agg-old', 'rss', 'Weak Aggregator', 'https://plink.anyfeeder.com/weak', 'https://plink.anyfeeder.com', 'filter', 'aggregator')`,
			),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, fulltext_mode, ai_summary_enabled, source_role)
				 VALUES ('f-orig-new', 'rss', 'Author Blog', 'https://author.dev/rss.xml', 'https://author.dev', 'core', 'auto', 1, 'original')`,
			),
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt,
					fulltext_status, ai_status, ai_tldr, ai_score, canonical_url, canonical_url_hash, dedup_state, is_read
				) VALUES (
					'old-agg-art', 'f-agg-old', 'agg-1', ?, 'Deep Guide to Distributed Consensus', ?, ?,
					'Tiny aggregator blurb.', 'rss', 'done', 'Cached TLDR from earlier', 4, ?, ?, 'none', 1
				)`,
			).bind(articleUrl, now - 1800, now - 1800, fpOld.canonicalUrl, fpOld.canonicalUrlHash),
		]);

		const richBody =
			"Distributed consensus protocols like Raft and Paxos guarantee linearizability across replicated state machines even under network partitions and node failures. ".repeat(
				12,
			);
		const origFeedXml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0"><channel><title>Author Blog</title><link>https://author.dev</link>
				<item>
					<guid>author-deep-1</guid>
					<title>Deep Guide to Distributed Consensus</title>
					<link>${articleUrl}</link>
					<author>Alice</author>
					<pubDate>${new Date(now * 1000).toUTCString()}</pubDate>
					<description><![CDATA[<p>${richBody}</p>]]></description>
				</item>
			</channel></rss>`;

		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(origFeedXml, { status: 200, headers: { "content-type": "application/xml" } }),
		);

		const feedRow = await env.DB.prepare("SELECT * FROM feeds WHERE id = 'f-orig-new'").first<Feed>();
		const { testEnv } = makeMockEnv();
		const res = await refreshFeed(testEnv, feedRow!, { isManual: true });

		expect(res.status).toBe("updated");
		expect(res.insertedCount).toBe(1);

		const oldRow = await env.DB.prepare(
			"SELECT id, canonical_article_id, dedup_state FROM articles WHERE id = 'old-agg-art'",
		).first<{ id: string; canonical_article_id: string | null; dedup_state: string }>();
		const newRow = await env.DB.prepare(
			"SELECT id, canonical_article_id, dedup_state, dedup_sibling_count, is_read, ai_tldr FROM articles WHERE feed_id = 'f-orig-new'",
		).first<{
			id: string;
			canonical_article_id: string | null;
			dedup_state: string;
			dedup_sibling_count: number;
			is_read: number;
			ai_tldr: string | null;
		}>();

		expect(newRow?.canonical_article_id).toBeNull();
		expect(newRow?.dedup_state).toBe("canonical");
		expect(newRow?.dedup_sibling_count).toBe(1);
		expect(newRow?.is_read).toBe(1); // inherited read state from old canonical
		expect(newRow?.ai_tldr).toBe("Cached TLDR from earlier"); // carried over AI summary
		expect(oldRow?.canonical_article_id).toBe(newRow?.id);
		expect(oldRow?.dedup_state).toBe("duplicate");
	});

	it("deduplicates overlapping feeds atomically via refreshFeedsBatch for manual refresh-all", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, fulltext_mode, ai_summary_enabled, source_role)
				 VALUES ('m-orig', 'rss', 'Manual Origin', 'https://manual-orig.test/rss.xml', 'https://manual-orig.test', 'core', 'auto', 1, 'original')`,
			),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, fulltext_mode, ai_summary_enabled, source_role)
				 VALUES ('m-agg', 'rss', 'Manual Aggregator', 'https://plink.anyfeeder.com/manual-agg', 'https://plink.anyfeeder.com', 'normal', 'auto', 1, 'aggregator')`,
			),
		]);

		const xmlOrig = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0"><channel><title>Manual Origin</title><link>https://manual-orig.test</link>
				<item>
					<guid>mo-1</guid>
					<title>Cloudflare Workers Batch Refresh Race Prevention</title>
					<link>https://manual-orig.test/posts/race-prevention</link>
					<pubDate>${new Date(now * 1000).toUTCString()}</pubDate>
					<description><![CDATA[<p>Detailed architecture note on eliminating intra-tick deduplication races during manual batch refreshes.</p>]]></description>
				</item>
			</channel></rss>`;
		const xmlAgg = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0"><channel><title>Manual Aggregator</title><link>https://plink.anyfeeder.com</link>
				<item>
					<guid>ma-1</guid>
					<title>Cloudflare Workers Batch Refresh Race Prevention</title>
					<link>https://manual-orig.test/posts/race-prevention?utm_source=manual_agg</link>
					<pubDate>${new Date(now * 1000).toUTCString()}</pubDate>
					<description><![CDATA[<p>Short repost snippet.</p>]]></description>
				</item>
			</channel></rss>`;

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("manual-orig.test")) return new Response(xmlOrig, { status: 200 });
			if (url.includes("plink.anyfeeder.com")) return new Response(xmlAgg, { status: 200 });
			return new Response("Not Found", { status: 404 });
		});

		const { results: feeds } = await env.DB.prepare("SELECT * FROM feeds WHERE id IN ('m-orig', 'm-agg')").all<Feed>();
		const { testEnv, workflowCalls } = makeMockEnv();
		const results = await refreshFeedsBatch(testEnv, feeds, { isManual: true });

		expect(results).toHaveLength(2);
		const { results: articles } = await env.DB.prepare(
			"SELECT id, feed_id, canonical_article_id, dedup_state FROM articles",
		).all<{ id: string; feed_id: string; canonical_article_id: string | null; dedup_state: string }>();
		const orig = articles.find((a) => a.feed_id === "m-orig")!;
		const agg = articles.find((a) => a.feed_id === "m-agg")!;

		expect(orig.canonical_article_id).toBeNull();
		expect(orig.dedup_state).toBe("canonical");
		expect(agg.canonical_article_id).toBe(orig.id);
		expect(agg.dedup_state).toBe("duplicate");
		expect(workflowCalls).toHaveLength(1);
		expect(workflowCalls[0].params).toMatchObject({ articleId: orig.id });
	});
});
