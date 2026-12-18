import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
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
import type {
	AppSettings,
	ArticleDetail,
	ArticleSummary,
	DedupBackfillResult,
	Feed,
	Folder,
} from "../src/shared/types";
import app from "../src/worker/app";
import { linkAsDuplicate } from "../src/worker/services/dedup";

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

async function reqJson<T = unknown>(
	path: string,
	init?: RequestInit,
	envOverride?: Env,
): Promise<{ status: number; data: T }> {
	const ctx = createExecutionContext();
	const res = await app.fetch(new Request(`https://example.test${path}`, init), envOverride ?? env, ctx);
	await waitOnExecutionContext(ctx);
	const data = (await res.json()) as T;
	return { status: res.status, data };
}

async function seedFolder(id: string, name: string): Promise<void> {
	await env.DB.prepare("INSERT INTO folders (id, name, sort_order) VALUES (?, ?, 10)").bind(id, name).run();
}

async function seedFeed(opts: {
	id: string;
	title: string;
	folder_id?: string | null;
	feed_url?: string;
	tier?: string;
	dedup_mode?: string;
	source_role?: string;
	ai_summary_enabled?: number;
	fulltext_mode?: string;
}): Promise<void> {
	const now = Math.floor(Date.now() / 1000);
	await env.DB.prepare(
		`INSERT INTO feeds (
			id, folder_id, type, title, feed_url, site_url, tier, fulltext_mode,
			ai_summary_enabled, auto_translate, dedup_mode, source_role, next_fetch_at, created_at, updated_at
		) VALUES (?, ?, 'rss', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
	)
		.bind(
			opts.id,
			opts.folder_id ?? null,
			opts.title,
			opts.feed_url ?? `https://${opts.id}.example.com/rss.xml`,
			`https://${opts.id}.example.com/`,
			opts.tier ?? "normal",
			opts.fulltext_mode ?? "auto",
			opts.ai_summary_enabled ?? 1,
			opts.dedup_mode ?? "inherit",
			opts.source_role ?? "auto",
			now,
			now,
			now,
		)
		.run();
}

async function seedArticle(opts: {
	id: string;
	feed_id: string;
	title: string;
	url?: string;
	comments_url?: string | null;
	excerpt?: string;
	content_r2_key?: string | null;
	translation_r2_key?: string | null;
	content_hash?: string | null;
	ai_status?: string;
	ai_tldr?: string | null;
	ai_points_json?: string | null;
	ai_tags_json?: string | null;
	ai_score?: number | null;
	ai_score_100?: number | null;
	ai_content_type?: string | null;
	ai_meta_json?: string | null;
	title_zh?: string | null;
	is_read?: number;
	is_starred?: number;
	published_at?: number;
	fetched_at?: number;
}): Promise<void> {
	const now = Math.floor(Date.now() / 1000);
	await env.DB.prepare(
		`INSERT INTO articles (
			id, feed_id, guid, url, title, title_zh, excerpt,
			content_r2_key, translation_r2_key, content_hash, comments_url,
			fulltext_status, ai_tldr, ai_points_json, ai_tags_json,
			ai_score, ai_score_100, ai_content_type, ai_meta_json, ai_status,
			is_read, is_starred, published_at, fetched_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rss', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			opts.id,
			opts.feed_id,
			`guid-${opts.id}`,
			opts.url ?? `https://example.com/${opts.id}`,
			opts.title,
			opts.title_zh ?? null,
			opts.excerpt ?? `Excerpt for ${opts.title}`,
			opts.content_r2_key ?? null,
			opts.translation_r2_key ?? null,
			opts.content_hash ?? null,
			opts.comments_url ?? null,
			opts.ai_tldr ?? null,
			opts.ai_points_json ?? null,
			opts.ai_tags_json ?? null,
			opts.ai_score ?? null,
			opts.ai_score_100 ?? null,
			opts.ai_content_type ?? null,
			opts.ai_meta_json ?? null,
			opts.ai_status ?? "skipped",
			opts.is_read ?? 0,
			opts.is_starred ?? 0,
			opts.published_at ?? now,
			opts.fetched_at ?? now,
		)
		.run();
}

describe("Dedup Backend API Routes", () => {
	beforeAll(async () => {
		await applyAllMigrations(env.DB);
	});

	beforeEach(async () => {
		await env.DB.batch([
			env.DB.prepare("DELETE FROM dedup_exclusions"),
			env.DB.prepare("DELETE FROM articles"),
			env.DB.prepare("DELETE FROM feeds"),
			env.DB.prepare("DELETE FROM folders"),
			env.DB.prepare("DELETE FROM settings"),
		]);
		await env.DB.batch([
			env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('dedup_enabled', 'true')"),
			env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('dedup_sensitivity', 'balanced')"),
			env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('dedup_window_hours', '72')"),
			env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('dedup_keep_aggregator_links', 'true')"),
			env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('dedup_semantic_enabled', 'true')"),
			env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('dedup_llm_tiebreaker_enabled', 'false')"),
		]);
	});

	it("filters duplicates in GET /api/articles & /updates, supports includeDuplicates, and enriches sibling metadata", async () => {
		await seedFolder("fol-1", "Tech");
		await seedFeed({ id: "f-orig", title: "Cloudflare Blog", folder_id: "fol-1", source_role: "original" });
		await seedFeed({ id: "f-hn", title: "Hacker News", folder_id: "fol-1", source_role: "aggregator" });
		await seedFeed({ id: "f-v2", title: "V2EX", folder_id: "fol-1", source_role: "aggregator" });

		const now = Math.floor(Date.now() / 1000);
		await seedArticle({
			id: "a-canon",
			feed_id: "f-orig",
			title: "Workers Dedup Launch",
			url: "https://blog.cloudflare.com/workers-dedup",
			published_at: now - 100,
			fetched_at: now - 50,
		});
		await seedArticle({
			id: "a-dup-hn",
			feed_id: "f-hn",
			title: "Workers Dedup Launch (HN)",
			url: "https://blog.cloudflare.com/workers-dedup?utm_source=hn",
			comments_url: "https://news.ycombinator.com/item?id=999001",
			published_at: now - 80,
			fetched_at: now - 40,
			is_starred: 1,
		});
		await seedArticle({
			id: "a-dup-v2",
			feed_id: "f-v2",
			title: "Workers Dedup Launch (V2EX)",
			url: "https://blog.cloudflare.com/workers-dedup?from=v2ex",
			comments_url: "https://v2ex.com/t/123456",
			published_at: now - 60,
			fetched_at: now - 30,
		});

		await linkAsDuplicate(env, {
			duplicateId: "a-dup-hn",
			canonicalId: "a-canon",
			reason: "exact_url",
			score: 1.0,
		});
		await linkAsDuplicate(env, {
			duplicateId: "a-dup-v2",
			canonicalId: "a-canon",
			reason: "exact_url",
			score: 1.0,
		});

		// Global view: only canonical visible, enriched with sibling feeds & best comments_url
		const globalRes = await reqJson<{ articles: ArticleSummary[]; hidden_duplicate_count?: number }>(
			"/api/articles?view=all",
		);
		expect(globalRes.status).toBe(200);
		expect(globalRes.data.articles).toHaveLength(1);
		expect(globalRes.data.hidden_duplicate_count).toBeUndefined();
		const canon = globalRes.data.articles[0];
		expect(canon.id).toBe("a-canon");
		expect(canon.dedup_state).toBe("canonical");
		expect(canon.dedup_sibling_count).toBe(2);
		expect(canon.dedup_sibling_feeds).toEqual(["Hacker News", "V2EX"]);
		expect(canon.dedup_comments_url).toBe("https://news.ycombinator.com/item?id=999001");

		// Starred view STILL shows starred duplicates
		const starredRes = await reqJson<{ articles: ArticleSummary[] }>("/api/articles?view=starred");
		expect(starredRes.data.articles.map((a) => a.id)).toEqual(["a-dup-hn"]);
		expect(starredRes.data.articles[0].canonical_feed_title).toBe("Cloudflare Blog");

		// Single-feed view (f-hn): hides duplicate by default and returns hidden_duplicate_count = 1
		const feedHiddenRes = await reqJson<{ articles: ArticleSummary[]; hidden_duplicate_count?: number }>(
			"/api/articles?feedId=f-hn",
		);
		expect(feedHiddenRes.data.articles).toHaveLength(0);
		expect(feedHiddenRes.data.hidden_duplicate_count).toBe(1);

		// Single-feed view with includeDuplicates=true: reveals duplicate with canonical_feed_title
		const feedRevealedRes = await reqJson<{ articles: ArticleSummary[]; hidden_duplicate_count?: number }>(
			"/api/articles?feedId=f-hn&includeDuplicates=true",
		);
		expect(feedRevealedRes.data.articles).toHaveLength(1);
		expect(feedRevealedRes.data.hidden_duplicate_count).toBeUndefined();
		expect(feedRevealedRes.data.articles[0].id).toBe("a-dup-hn");
		expect(feedRevealedRes.data.articles[0].canonical_article_id).toBe("a-canon");
		expect(feedRevealedRes.data.articles[0].canonical_feed_title).toBe("Cloudflare Blog");
		expect(feedRevealedRes.data.articles[0].dedup_match_reason).toBe("exact_url");
		expect(feedRevealedRes.data.articles[0].dedup_score).toBe(1);

		// /api/articles/updates respects dedup filtering & includeDuplicates
		const updatesGlobal = await reqJson<{ count: number }>(`/api/articles/updates?since=${now - 200}`);
		expect(updatesGlobal.data.count).toBe(1);
		const updatesFeedDefault = await reqJson<{ count: number }>(
			`/api/articles/updates?since=${now - 200}&feedId=f-hn`,
		);
		expect(updatesFeedDefault.data.count).toBe(0);
		const updatesFeedInc = await reqJson<{ count: number }>(
			`/api/articles/updates?since=${now - 200}&feedId=f-hn&includeDuplicates=true`,
		);
		expect(updatesFeedInc.data.count).toBe(1);

		// Disabling dedup_keep_aggregator_links suppresses dedup_comments_url
		await reqJson("/api/settings", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ dedup_keep_aggregator_links: "false" }),
		});
		const noLinksRes = await reqJson<{ articles: ArticleSummary[] }>("/api/articles?view=all");
		expect(noLinksRes.data.articles[0].dedup_comments_url).toBeNull();
	});

	it("hydrates GET /api/articles/:id with siblings, R2 fallback, AI/translation reuse, and scoped opened_at", async () => {
		await seedFeed({ id: "f-a", title: "Original Source", source_role: "original" });
		await seedFeed({ id: "f-b", title: "Aggregator Mirror", source_role: "aggregator" });

		await env.BUCKET.put("articles/f-a/a-1.html", "<article><p>Canonical Full Body</p></article>");
		await env.BUCKET.put(
			"translations/f-a/a-1.json",
			JSON.stringify({
				target_language: "zh-CN",
				model: "test-model",
				translated_at: 1700000000,
				segments: [{ original: "Canonical Full Body", translated: "主文完整内容" }],
			}),
		);

		await seedArticle({
			id: "a-1",
			feed_id: "f-a",
			title: "Original Post",
			title_zh: "原创文章标题",
			content_r2_key: "articles/f-a/a-1.html",
			translation_r2_key: "translations/f-a/a-1.json",
			content_hash: "samehash12345678",
			ai_status: "done",
			ai_tldr: "High-signal AI TL;DR",
			ai_points_json: JSON.stringify(["Point 1", "Point 2"]),
			ai_tags_json: JSON.stringify(["cloudflare", "rss"]),
			ai_score: 5,
			ai_score_100: 92,
			ai_content_type: "engineering",
			ai_meta_json: JSON.stringify({ verdict: "Must read" }),
		});
		await seedArticle({
			id: "a-2",
			feed_id: "f-b",
			title: "Mirror Post",
			content_r2_key: null, // skipped R2 put
			translation_r2_key: null,
			content_hash: "samehash12345678",
			ai_status: "skipped",
			comments_url: "https://news.ycombinator.com/item?id=888",
		});

		await linkAsDuplicate(env, {
			duplicateId: "a-2",
			canonicalId: "a-1",
			reason: "content_hash",
			score: 0.99,
		});

		const detailRes = await reqJson<{ article: ArticleDetail }>("/api/articles/a-2");
		expect(detailRes.status).toBe(200);
		const art = detailRes.data.article;
		expect(art.content_html).toContain("Canonical Full Body");
		expect(art.ai_reused_from_canonical).toBe(true);
		expect(art.ai_tldr).toBe("High-signal AI TL;DR");
		expect(art.ai_points).toEqual(["Point 1", "Point 2"]);
		expect(art.ai_tags).toEqual(["cloudflare", "rss"]);
		expect(art.ai_score).toBe(5);
		expect(art.ai_score_100).toBe(92);
		expect(art.ai_content_type).toBe("engineering");
		expect(art.ai_meta).toEqual({ verdict: "Must read" });
		expect(art.title_zh).toBe("原创文章标题");
		expect(art.has_translation).toBe(true);
		expect(art.translation?.segments[0].translated).toBe("主文完整内容");
		expect(art.canonical_article).toEqual({
			id: "a-1",
			feed_id: "f-a",
			feed_title: "Original Source",
			title: "Original Post",
			title_zh: "原创文章标题",
		});
		expect(art.cluster_siblings).toHaveLength(2);
		expect(art.cluster_siblings?.[0].id).toBe("a-1");
		expect(art.cluster_siblings?.[0].is_canonical).toBe(true);
		expect(art.cluster_siblings?.[1].id).toBe("a-2");
		expect(art.cluster_siblings?.[1].is_canonical).toBe(false);

		// opened_at updated ONLY on a-2, NOT on a-1
		const openedRows = await env.DB.prepare("SELECT id, opened_at FROM articles ORDER BY id ASC").all<{
			id: string;
			opened_at: number | null;
		}>();
		expect(openedRows.results).toEqual([
			{ id: "a-1", opened_at: null },
			{ id: "a-2", opened_at: expect.any(Number) },
		]);

		// When content_hash differs, translation is NOT reused
		await env.DB.prepare("UPDATE articles SET content_hash = 'differenthash999' WHERE id = 'a-2'").run();
		const diffHashRes = await reqJson<{ article: ArticleDetail }>("/api/articles/a-2");
		expect(diffHashRes.data.article.ai_reused_from_canonical).toBe(true);
		expect(diffHashRes.data.article.translation).toBeNull();
		expect(diffHashRes.data.article.has_translation).toBe(false);
	});

	it("syncs cluster read/dislike state in PATCH /api/articles/:id and scopes mark-all-read accurately", async () => {
		await seedFolder("fol-a", "Folder A");
		await seedFolder("fol-b", "Folder B");
		await seedFeed({ id: "f-1", title: "Feed 1", folder_id: "fol-a" });
		await seedFeed({ id: "f-2", title: "Feed 2", folder_id: "fol-b" });

		await seedArticle({ id: "c1", feed_id: "f-1", title: "Cluster 1 Canon" });
		await seedArticle({ id: "d1", feed_id: "f-2", title: "Cluster 1 Dup" });
		await linkAsDuplicate(env, { duplicateId: "d1", canonicalId: "c1", reason: "exact_url", score: 1.0 });

		// Marking canonical read syncs sibling read_at & is_read
		await reqJson("/api/articles/c1", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ is_read: true }),
		});
		let rows = await env.DB.prepare("SELECT id, is_read, read_at, is_disliked FROM articles ORDER BY id").all<{
			id: string;
			is_read: number;
			read_at: number | null;
			is_disliked: number;
		}>();
		expect(rows.results.every((r) => r.is_read === 1 && r.read_at !== null)).toBe(true);

		// Marking sibling unread syncs canonical unread
		await reqJson("/api/articles/d1", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ is_read: false }),
		});
		rows = await env.DB.prepare("SELECT id, is_read, read_at, is_disliked FROM articles ORDER BY id").all();
		expect(rows.results.every((r) => r.is_read === 0 && r.read_at === null)).toBe(true);

		// Disliking target marks target is_disliked=1 and marks cluster siblings is_read=1 WITHOUT disliking siblings
		await reqJson("/api/articles/c1", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ is_disliked: true }),
		});
		rows = await env.DB.prepare("SELECT id, is_read, read_at, is_disliked FROM articles ORDER BY id").all();
		expect(rows.results).toEqual([
			{ id: "c1", is_read: 1, read_at: expect.any(Number), is_disliked: 1 },
			{ id: "d1", is_read: 1, read_at: expect.any(Number), is_disliked: 0 },
		]);

		// Reset to unread for mark-all-read single-feed & folder tests
		await env.DB.prepare("UPDATE articles SET is_read = 0, read_at = NULL, is_disliked = 0").run();

		// Clearing f-2 (only owns folded duplicate d1) MUST NOT mark f-1's canonical c1 read
		await reqJson("/api/articles/mark-all-read", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ feedId: "f-2" }),
		});
		rows = await env.DB.prepare("SELECT id, is_read, read_at, is_disliked FROM articles ORDER BY id").all();
		expect(rows.results.find((r) => r.id === "c1")?.is_read).toBe(0);
		expect(rows.results.find((r) => r.id === "d1")?.is_read).toBe(1);

		// Reset and clear f-1 (owns canonical c1): MUST mark both c1 and sibling d1 read
		await env.DB.prepare("UPDATE articles SET is_read = 0, read_at = NULL").run();
		await reqJson("/api/articles/mark-all-read", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ feedId: "f-1" }),
		});
		rows = await env.DB.prepare("SELECT id, is_read, read_at, is_disliked FROM articles ORDER BY id").all();
		expect(rows.results.every((r) => r.is_read === 1)).toBe(true);

		// Reset and clear fol-a (contains f-1 canonical): MUST cascade to d1 in fol-b
		await env.DB.prepare("UPDATE articles SET is_read = 0, read_at = NULL").run();
		await reqJson("/api/articles/mark-all-read", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ folderId: "fol-a" }),
		});
		rows = await env.DB.prepare("SELECT id, is_read, read_at, is_disliked FROM articles ORDER BY id").all();
		expect(rows.results.every((r) => r.is_read === 1)).toBe(true);
	});

	it("handles POST /api/articles/:id/unmerge and POST /api/articles/:id/promote", async () => {
		await seedFeed({ id: "f-1", title: "Feed 1", ai_summary_enabled: 1 });
		await seedFeed({ id: "f-2", title: "Feed 2", ai_summary_enabled: 1 });

		await seedArticle({ id: "a1", feed_id: "f-1", title: "Story A", is_read: 1, ai_status: "done", ai_tldr: "TLDR A" });
		await seedArticle({ id: "a2", feed_id: "f-2", title: "Story A Copy", is_read: 1, ai_status: "skipped" });
		await seedArticle({ id: "a3", feed_id: "f-2", title: "Story A Copy 2", is_read: 1, ai_status: "skipped" });

		await linkAsDuplicate(env, { duplicateId: "a2", canonicalId: "a1", reason: "exact_url", score: 1.0 });
		await linkAsDuplicate(env, { duplicateId: "a3", canonicalId: "a1", reason: "title_sim", score: 0.91 });

		// Promote a2 -> becomes canonical with a1 & a3 as duplicates, reusing a1's AI summary
		const promoteRes = await reqJson<{ ok: boolean; result: { promoted: boolean; newCanonicalId: string; oldCanonicalId: string } }>(
			"/api/articles/a2/promote",
			{ method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
		);
		expect(promoteRes.status).toBe(200);
		expect(promoteRes.data.ok).toBe(true);
		expect(promoteRes.data.result.promoted).toBe(true);
		expect(promoteRes.data.result.newCanonicalId).toBe("a2");
		expect(promoteRes.data.result.oldCanonicalId).toBe("a1");

		// Unmerge a3 with restoreUnread + triggerPipeline (mock ARTICLE_PIPELINE so no dangling workflow runs across tests)
		const createdWorkflows: Array<{ id?: string; params?: unknown }> = [];
		const mockEnv = {
			...env,
			ARTICLE_PIPELINE: {
				create: async (opts: { id?: string; params?: unknown }) => {
					createdWorkflows.push(opts);
					return { id: opts.id ?? "wf-mock" };
				},
			},
		} as unknown as Env;

		const unmergeRes = await reqJson<{ ok: boolean; result: { unmerged: boolean; exclusionRecorded: boolean } }>(
			"/api/articles/a3/unmerge",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ restoreUnread: true, triggerPipeline: true }),
			},
			mockEnv,
		);
		expect(unmergeRes.status).toBe(200);
		expect(unmergeRes.data.ok).toBe(true);
		expect(unmergeRes.data.result.unmerged).toBe(true);
		expect(unmergeRes.data.result.exclusionRecorded).toBe(true);
		expect(createdWorkflows).toHaveLength(1);
		expect(createdWorkflows[0].params).toEqual({ articleId: "a3", feedId: "f-2" });

		const a3Row = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, is_read, ai_status FROM articles WHERE id = 'a3'",
		).first<{ canonical_article_id: string | null; dedup_state: string; is_read: number; ai_status: string }>();
		expect(a3Row).toEqual({
			canonical_article_id: null,
			dedup_state: "unmerged",
			is_read: 0,
			ai_status: "pending",
		});
	});

	it("excludes duplicates from feed/folder counts, updates feed/folder dedup policies, and preserves promoted R2 on feed delete", async () => {
		await seedFolder("fol-1", "AI");
		await seedFeed({ id: "f-src", title: "Source Feed", folder_id: "fol-1" });
		await seedFeed({ id: "f-surv", title: "Survivor Feed", folder_id: "fol-1" });

		// Shared R2 body owned by f-src and an unshared R2 body owned by f-src
		await env.BUCKET.put("articles/f-src/shared.html", "<p>Shared body that must survive</p>");
		await env.BUCKET.put("articles/f-src/orphan.html", "<p>Unshared body to delete</p>");

		await seedArticle({
			id: "src-canon",
			feed_id: "f-src",
			title: "Shared Story",
			content_r2_key: "articles/f-src/shared.html",
		});
		await seedArticle({
			id: "src-solo",
			feed_id: "f-src",
			title: "Solo Story",
			content_r2_key: "articles/f-src/orphan.html",
		});
		await seedArticle({
			id: "surv-dup",
			feed_id: "f-surv",
			title: "Shared Story (Mirror)",
			content_r2_key: null, // relies on canonical's R2 key
			is_starred: 1,
		});
		await linkAsDuplicate(env, { duplicateId: "surv-dup", canonicalId: "src-canon", reason: "exact_url", score: 1.0 });

		// GET /api/feeds & GET /api/folders unread & total counts exclude folded duplicates
		const feedsRes = await reqJson<{
			feeds: Feed[];
			counts: { total: number; unread: number; starred: number };
		}>("/api/feeds");
		expect(feedsRes.data.counts.total).toBe(2); // src-canon + src-solo (surv-dup excluded)
		expect(feedsRes.data.counts.unread).toBe(2);
		expect(feedsRes.data.counts.starred).toBe(1); // starred duplicate still counted!
		expect(feedsRes.data.feeds.find((f) => f.id === "f-surv")?.unread_count).toBe(0);

		const foldersRes = await reqJson<{ folders: Folder[] }>("/api/folders");
		expect(foldersRes.data.folders[0].unread_count).toBe(2);

		// PATCH /api/feeds/:id updates dedup_mode & source_role
		const patchFeedRes = await reqJson<{ feed: Feed }>("/api/feeds/f-surv", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ dedup_mode: "disabled", source_role: "aggregator" }),
		});
		expect(patchFeedRes.status).toBe(200);
		expect(patchFeedRes.data.feed.dedup_mode).toBe("disabled");
		expect(patchFeedRes.data.feed.source_role).toBe("aggregator");

		// PATCH /api/folders/:id/policy cascades dedup_mode & source_role to folder feeds
		const patchFolderRes = await reqJson<{ ok: boolean; updatedFeeds: number }>("/api/folders/fol-1/policy", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ dedup_mode: "enabled", source_role: "original" }),
		});
		expect(patchFolderRes.status).toBe(200);
		expect(patchFolderRes.data.updatedFeeds).toBe(2);
		const updatedFeed = await env.DB.prepare("SELECT dedup_mode, source_role FROM feeds WHERE id = 'f-surv'").first<{
			dedup_mode: string;
			source_role: string;
		}>();
		expect(updatedFeed).toEqual({ dedup_mode: "enabled", source_role: "original" });

		// DELETE /api/feeds/f-src promotes surv-dup BEFORE delete and preserves shared R2 key!
		const delRes = await reqJson<{ ok: boolean }>("/api/feeds/f-src", { method: "DELETE" });
		expect(delRes.status).toBe(200);
		expect(delRes.data.ok).toBe(true);

		const survRow = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, content_r2_key FROM articles WHERE id = 'surv-dup'",
		).first<{ canonical_article_id: string | null; dedup_state: string; content_r2_key: string | null }>();
		expect(survRow?.canonical_article_id).toBeNull();
		expect(survRow?.dedup_state).toBe("none"); // lone canonical reset by trigger after old canon deleted
		expect(survRow?.content_r2_key).toBe("articles/f-src/shared.html");

		// Shared R2 body preserved; unshared R2 body deleted
		expect(await env.BUCKET.get("articles/f-src/shared.html")).not.toBeNull();
		expect(await env.BUCKET.get("articles/f-src/orphan.html")).toBeNull();
	});

	it("passes through dedup settings, runs POST /api/dedup/backfill, and reports GET /api/dedup/stats", async () => {
		// Settings GET & PATCH
		const patchSettingsRes = await reqJson<{ settings: AppSettings }>("/api/settings", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				dedup_enabled: "true",
				dedup_sensitivity: "aggressive",
				dedup_window_hours: "168",
				dedup_keep_aggregator_links: "true",
				dedup_semantic_enabled: "false",
				dedup_llm_tiebreaker_enabled: "true",
			}),
		});
		expect(patchSettingsRes.status).toBe(200);
		expect(patchSettingsRes.data.settings.dedup_sensitivity).toBe("aggressive");
		expect(patchSettingsRes.data.settings.dedup_window_hours).toBe("168");
		expect(patchSettingsRes.data.settings.dedup_semantic_enabled).toBe("false");
		expect(patchSettingsRes.data.settings.dedup_llm_tiebreaker_enabled).toBe("true");

		const getSettingsRes = await reqJson<{ settings: AppSettings }>("/api/settings");
		expect(getSettingsRes.data.settings.dedup_sensitivity).toBe("aggressive");

		// Seed two legacy articles with same URL (no fingerprints yet)
		await seedFeed({ id: "f-orig", title: "Original", source_role: "original" });
		await seedFeed({ id: "f-agg", title: "Aggregator", source_role: "aggregator" });
		const now = Math.floor(Date.now() / 1000);
		await seedArticle({
			id: "leg-1",
			feed_id: "f-orig",
			title: "Cloudflare Releases Cross-Feed Deduplication Engine",
			url: "https://blog.example.com/posts/dedup-launch?utm_source=rss",
			published_at: now - 300,
		});
		await seedArticle({
			id: "leg-2",
			feed_id: "f-agg",
			title: "Cloudflare Releases Cross-Feed Deduplication Engine",
			url: "https://blog.example.com/posts/dedup-launch?ref=hn",
			published_at: now - 200,
		});

		// Dry-run backfill
		const dryRes = await reqJson<DedupBackfillResult>("/api/dedup/backfill", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ days: 7, dryRun: true }),
		});
		expect(dryRes.status).toBe(200);
		expect(dryRes.data.dry_run).toBe(true);
		expect(dryRes.data.scanned).toBe(2);
		expect(dryRes.data.merged).toBe(1);

		// Stats before real backfill: 0 duplicates, 0 clusters, 2 pending_semantic
		const statsBefore = await reqJson<{
			total_duplicates: number;
			total_clusters: number;
			pending_semantic: number;
		}>("/api/dedup/stats");
		expect(statsBefore.status).toBe(200);
		expect(statsBefore.data).toEqual({
			total_duplicates: 0,
			total_clusters: 0,
			pending_semantic: 2,
		});

		// Real backfill
		const runRes = await reqJson<DedupBackfillResult>("/api/dedup/backfill", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ days: 7, dryRun: false }),
		});
		expect(runRes.status).toBe(200);
		expect(runRes.data.dry_run).toBe(false);
		expect(runRes.data.merged).toBe(1);
		expect(runRes.data.done).toBe(true);

		// Stats after backfill: 1 duplicate, 1 cluster, 1 pending_semantic
		const statsAfter = await reqJson<{
			total_duplicates: number;
			total_clusters: number;
			pending_semantic: number;
		}>("/api/dedup/stats");
		expect(statsAfter.status).toBe(200);
		expect(statsAfter.data).toEqual({
			total_duplicates: 1,
			total_clusters: 1,
			pending_semantic: 1,
		});
	});
});
