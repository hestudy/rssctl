import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type {
	AiContentType,
	AiMeta,
	ArticleDetail,
	ArticleSortMode,
	ArticleSummarizeMode,
	ArticleSummary,
	ArticleTranslation,
	FeedTier,
} from "../../shared/types";
import { enrichArticleWithAi, translateArticleBilingual } from "../services/ai";
import { extractFulltextForArticle } from "../services/fulltext";
import {
	DEFAULT_SELF_HOSTS,
	getPreviousProxySecret,
	mirrorArticleImagesToR2,
	resolveDisplayIconUrl,
	rewriteHtmlImageProxyUrls,
} from "../services/image-proxy";
import { refreshSingleArticle } from "../services/rss-fetcher";

/**
 * Shared predicate for articles that belong in the main unread inbox & unread counters:
 * excludes muted/disliked items, and for 'filter'-tier feeds surfaces only boosted or 4★+ articles.
 */
export const INBOX_VISIBLE_SQL =
	"a.is_muted = 0 AND a.is_disliked = 0 AND (f.tier != 'filter' OR a.is_boosted = 1 OR a.ai_score >= 4)";

interface ArticleRow {
	id: string;
	feed_id: string;
	feed_title: string;
	feed_type: "rss" | "newsletter";
	feed_tier: FeedTier;
	feed_icon_url: string | null;
	guid: string;
	url: string | null;
	title: string;
	title_zh: string | null;
	author: string | null;
	published_at: number;
	fetched_at: number;
	excerpt: string;
	content_r2_key: string | null;
	translation_r2_key: string | null;
	fulltext_status: ArticleSummary["fulltext_status"];
	ai_tldr: string | null;
	ai_points_json: string | null;
	ai_tags_json: string | null;
	ai_score: number | null;
	ai_score_100?: number | null;
	ai_content_type?: string | null;
	ai_meta_json?: string | null;
	ai_status: ArticleSummary["ai_status"];
	ai_error: string | null;
	is_read: number;
	is_starred: number;
	is_muted: number;
	is_boosted: number;
	is_disliked: number;
	matched_rule_id: string | null;
	opened_at: number | null;
	read_at: number | null;
}

const VALID_AI_CONTENT_TYPES = new Set<string>([
	"news",
	"release",
	"engineering",
	"tutorial",
	"opinion",
	"research",
	"roundup",
	"other",
]);

function safeParseArray(raw: string | null): string[] {
	if (!raw) return [];
	try {
		const val = JSON.parse(raw);
		return Array.isArray(val) ? val.map(String) : [];
	} catch {
		return [];
	}
}

function safeParseAiContentType(raw: string | null | undefined): AiContentType | null {
	if (!raw) return null;
	const normalized = raw.trim().toLowerCase();
	return VALID_AI_CONTENT_TYPES.has(normalized) ? (normalized as AiContentType) : null;
}

function safeParseAiMeta(raw: string | null | undefined): AiMeta | null {
	if (!raw) return null;
	try {
		const val = JSON.parse(raw);
		if (!val || typeof val !== "object" || Array.isArray(val)) return null;
		return val as AiMeta;
	} catch {
		return null;
	}
}

function mapArticleRow(row: ArticleRow): ArticleSummary {
	return {
		id: row.id,
		feed_id: row.feed_id,
		feed_title: row.feed_title,
		feed_type: row.feed_type,
		feed_tier: row.feed_tier || "normal",
		feed_icon_url: row.feed_icon_url,
		guid: row.guid,
		url: row.url,
		title: row.title,
		title_zh: row.title_zh,
		author: row.author,
		published_at: row.published_at,
		fetched_at: row.fetched_at,
		excerpt: row.excerpt,
		fulltext_status: row.fulltext_status,
		ai_tldr: row.ai_tldr,
		ai_points: safeParseArray(row.ai_points_json),
		ai_tags: safeParseArray(row.ai_tags_json),
		ai_score: row.ai_score,
		ai_score_100: typeof row.ai_score_100 === "number" ? row.ai_score_100 : null,
		ai_content_type: safeParseAiContentType(row.ai_content_type),
		ai_meta: safeParseAiMeta(row.ai_meta_json),
		ai_status: row.ai_status,
		ai_error: row.ai_error,
		is_read: row.is_read === 1,
		is_starred: row.is_starred === 1,
		is_muted: row.is_muted === 1,
		is_boosted: row.is_boosted === 1,
		is_disliked: row.is_disliked === 1,
		matched_rule_id: row.matched_rule_id ?? null,
		opened_at: row.opened_at ?? null,
		read_at: row.read_at,
		has_translation: Boolean(row.translation_r2_key),
	};
}

function sanitizeFtsQuery(input: string): string {
	const tokens = input
		.replace(/["'*()[\]{}:^~]/g, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	return tokens.map((t) => `"${t}"*`).join(" ");
}

function buildArticleFilterSql(params: {
	view: string;
	feedId?: string;
	folderId?: string;
	q: string;
	unreadOnly: boolean;
	includeMuted?: boolean;
}): { joinFts: string; where: string[]; binds: unknown[] } {
	const where: string[] = [];
	const binds: unknown[] = [];
	let joinFts = "";

	if (params.q) {
		const ftsQuery = sanitizeFtsQuery(params.q);
		if (ftsQuery) {
			joinFts = "JOIN articles_fts fts ON fts.rowid = a.rowid";
			where.push("articles_fts MATCH ?");
			binds.push(ftsQuery);
		}
	}

	if (params.feedId) {
		where.push("a.feed_id = ?");
		binds.push(params.feedId);
	}
	if (params.folderId) {
		where.push("f.folder_id = ?");
		binds.push(params.folderId);
	}

	if (!params.includeMuted) {
		where.push("a.is_muted = 0");
	}

	if (params.view === "unread" || params.unreadOnly) {
		where.push("a.is_read = 0");
		// Main unread inbox and folder unread views hide disliked items and non-promoted articles from 'filter'-tier feeds
		const applyFilterTierGate =
			!params.feedId &&
			params.view !== "starred" &&
			params.view !== "newsletters";
		if (applyFilterTierGate) {
			where.push(INBOX_VISIBLE_SQL);
		} else if (params.view !== "starred") {
			where.push("a.is_disliked = 0");
		}
	}
	if (params.view === "starred") {
		where.push("a.is_starred = 1");
	}
	if (params.view === "newsletters") {
		where.push("f.type = 'newsletter'");
		where.push("a.is_disliked = 0");
	}
	if (params.view === "high-score") {
		where.push("a.is_disliked = 0");
		where.push("(a.ai_score >= 4 OR a.is_boosted = 1)");
	}

	return { joinFts, where, binds };
}

export const articlesRoutes = new Hono<{ Bindings: Env }>()
	.get("/articles", async (c) => {
		const view = c.req.query("view") || "all";
		const feedId = c.req.query("feedId");
		const folderId = c.req.query("folderId");
		const q = c.req.query("q")?.trim() || "";
		const unreadOnly = c.req.query("unreadOnly") === "true";
		const includeMuted = c.req.query("includeMuted") === "true";
		const sort: ArticleSortMode = c.req.query("sort") === "score" ? "score" : "latest";
		const limit = Math.min(100, Math.max(1, Number(c.req.query("limit")) || 40));
		const offset = Math.max(0, Number(c.req.query("offset")) || 0);

		const { joinFts, where, binds } = buildArticleFilterSql({ view, feedId, folderId, q, unreadOnly, includeMuted });

		const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
		const orderBySql =
			sort === "score"
				? "ORDER BY COALESCE(a.ai_score_100, COALESCE(a.ai_score, 0) * 18) DESC, a.published_at DESC, a.id DESC"
				: "ORDER BY a.published_at DESC, a.fetched_at DESC";
		const sql = `
			SELECT a.*, f.title AS feed_title, f.type AS feed_type, f.tier AS feed_tier, f.icon_url AS feed_icon_url
			FROM articles a
			JOIN feeds f ON f.id = a.feed_id
			${joinFts}
			${whereSql}
			${orderBySql}
			LIMIT ? OFFSET ?
		`;

		const [{ results }, latestRow] = await Promise.all([
			c.env.DB.prepare(sql)
				.bind(...binds, limit, offset)
				.all<ArticleRow>(),
			c.env.DB.prepare("SELECT COALESCE(MAX(fetched_at), 0) AS latest FROM articles").first<{ latest: number }>(),
		]);

		const iconCache = new Map<string, Promise<string | null>>();
		const articles = await Promise.all(
			results.map(async (row) => {
				let iconPromise = iconCache.get(row.feed_id);
				if (!iconPromise) {
					iconPromise = resolveDisplayIconUrl(row.feed_icon_url, row.url, c.env.IMAGE_PROXY_SECRET);
					iconCache.set(row.feed_id, iconPromise);
				}
				const mapped = mapArticleRow(row);
				mapped.feed_icon_url = await iconPromise;
				return mapped;
			}),
		);

		return c.json({
			articles,
			has_more: results.length === limit,
			synced_at: latestRow?.latest ?? 0,
		});
	})
	.get("/articles/updates", async (c) => {
		const since = Math.max(0, Math.floor(Number(c.req.query("since")) || 0));
		const view = c.req.query("view") || "all";
		const feedId = c.req.query("feedId");
		const folderId = c.req.query("folderId");
		const q = c.req.query("q")?.trim() || "";
		const unreadOnly = c.req.query("unreadOnly") === "true";

		const { joinFts, where, binds } = buildArticleFilterSql({ view, feedId, folderId, q, unreadOnly });
		where.push("a.fetched_at > ?");
		binds.push(since);

		const sql = `
			SELECT COUNT(*) AS count
			FROM articles a
			JOIN feeds f ON f.id = a.feed_id
			${joinFts}
			WHERE ${where.join(" AND ")}
		`;
		const row = await c.env.DB.prepare(sql).bind(...binds).first<{ count: number }>();
		return c.json({ count: row?.count ?? 0 });
	})
	.get("/articles/:id", async (c) => {
		const id = c.req.param("id");
		const row = await c.env.DB.prepare(
			`SELECT a.*, f.title AS feed_title, f.type AS feed_type, f.tier AS feed_tier, f.icon_url AS feed_icon_url
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.id = ?`,
		)
			.bind(id)
			.first<ArticleRow>();

		if (!row) return c.json({ error: "文章不存在" }, 404);

		// Record first genuine open timestamp asynchronously (separate from bulk mark-all-read / auto-decay)
		if (row.opened_at === null) {
			const now = Math.floor(Date.now() / 1000);
			row.opened_at = now;
			c.executionCtx.waitUntil(
				c.env.DB.prepare("UPDATE articles SET opened_at = COALESCE(opened_at, ?) WHERE id = ?")
					.bind(now, id)
					.run()
					.catch(() => {}),
			);
		}

		let contentHtml = `<p>${row.excerpt}</p>`;
		if (row.content_r2_key) {
			const obj = await c.env.BUCKET.get(row.content_r2_key);
			if (obj) contentHtml = await obj.text();
		}

		let requestHost = "";
		try {
			requestHost = new URL(c.req.url).hostname.toLowerCase();
		} catch {
			requestHost = "";
		}
		const blockedHosts = requestHost ? [requestHost, ...DEFAULT_SELF_HOSTS] : [...DEFAULT_SELF_HOSTS];

		const [rewrittenHtml, displayIconUrl] = await Promise.all([
			rewriteHtmlImageProxyUrls(contentHtml, {
				secret: c.env.IMAGE_PROXY_SECRET,
				previousSecret: getPreviousProxySecret(c.env),
				articleUrl: row.url,
				blockedHosts,
			}),
			resolveDisplayIconUrl(row.feed_icon_url, row.url, c.env.IMAGE_PROXY_SECRET),
		]);

		let translation: ArticleTranslation | null = null;
		if (row.translation_r2_key) {
			const tObj = await c.env.BUCKET.get(row.translation_r2_key);
			if (tObj) {
				try {
					translation = (await tObj.json()) as ArticleTranslation;
				} catch {
					translation = null;
				}
			}
		}

		const detail: ArticleDetail = {
			...mapArticleRow(row),
			feed_icon_url: displayIconUrl,
			content_html: rewrittenHtml,
			translation,
		};

		return c.json({ article: detail });
	})
	.patch("/articles/:id", async (c) => {
		const id = c.req.param("id");
		const body = await c.req
			.json<{ is_read?: boolean; is_starred?: boolean; is_disliked?: boolean }>()
			.catch(() => ({} as Record<string, never>));

		const now = Math.floor(Date.now() / 1000);
		const sets: string[] = [];
		const vals: unknown[] = [];

		if (typeof body.is_read === "boolean") {
			sets.push("is_read = ?", "read_at = ?");
			vals.push(body.is_read ? 1 : 0, body.is_read ? now : null);
		}
		if (typeof body.is_starred === "boolean") {
			sets.push("is_starred = ?");
			vals.push(body.is_starred ? 1 : 0);
			if (body.is_starred) {
				sets.push("is_disliked = 0");
			}
		}
		if (typeof body.is_disliked === "boolean") {
			sets.push("is_disliked = ?");
			vals.push(body.is_disliked ? 1 : 0);
			if (body.is_disliked) {
				sets.push("is_starred = 0");
				if (typeof body.is_read !== "boolean") {
					sets.push("is_read = 1", "read_at = COALESCE(read_at, ?)");
					vals.push(now);
				}
			}
		}

		if (sets.length > 0) {
			vals.push(id);
			await c.env.DB.prepare(`UPDATE articles SET ${sets.join(", ")} WHERE id = ?`)
				.bind(...vals)
				.run();
		}

		// Pin starred article images in R2 (`images/pinned/`) so starred archive never suffers image rot
		if (body.is_starred === true) {
			c.executionCtx.waitUntil(
				(async () => {
					const row = await c.env.DB.prepare("SELECT content_r2_key, url FROM articles WHERE id = ?")
						.bind(id)
						.first<{ content_r2_key: string | null; url: string | null }>();
					if (!row?.content_r2_key) return;
					const obj = await c.env.BUCKET.get(row.content_r2_key);
					if (!obj) return;
					const html = await obj.text();
					await mirrorArticleImagesToR2(c.env, {
						html,
						articleUrl: row.url,
						pin: true,
						maxImages: 12,
					});
				})().catch(() => {}),
			);
		}

		return c.json({ ok: true });
	})
	.post("/articles/mark-all-read", async (c) => {
		const body = await c.req
			.json<{ feedId?: string; folderId?: string; view?: string }>()
			.catch(() => ({} as Record<string, never>));
		const now = Math.floor(Date.now() / 1000);

		if (body.feedId) {
			await c.env.DB.prepare("UPDATE articles SET is_read = 1, read_at = ? WHERE feed_id = ? AND is_read = 0")
				.bind(now, body.feedId)
				.run();
		} else if (body.folderId) {
			await c.env.DB.prepare(
				`UPDATE articles SET is_read = 1, read_at = ?
				 WHERE is_read = 0 AND feed_id IN (SELECT id FROM feeds WHERE folder_id = ?)`,
			)
				.bind(now, body.folderId)
				.run();
		} else if (body.view === "newsletters") {
			await c.env.DB.prepare(
				`UPDATE articles SET is_read = 1, read_at = ?
				 WHERE is_read = 0 AND feed_id IN (SELECT id FROM feeds WHERE type = 'newsletter')`,
			)
				.bind(now)
				.run();
		} else if (body.view === "high-score") {
			await c.env.DB.prepare(
				`UPDATE articles SET is_read = 1, read_at = ?
				 WHERE is_read = 0 AND is_muted = 0 AND is_disliked = 0 AND (ai_score >= 4 OR is_boosted = 1)`,
			)
				.bind(now)
				.run();
		} else {
			await c.env.DB.prepare("UPDATE articles SET is_read = 1, read_at = ? WHERE is_read = 0")
				.bind(now)
				.run();
		}

		return c.json({ ok: true });
	})
	.post("/articles/:id/refresh", async (c) => {
		const id = c.req.param("id");
		const result = await refreshSingleArticle(c.env, id);
		if (!result) return c.json({ error: "文章不存在" }, 404);
		return c.json({ result });
	})
	.post("/articles/:id/fulltext", async (c) => {
		const id = c.req.param("id");
		const preferBrowser = c.req.query("browser") === "true";
		const result = await extractFulltextForArticle(c.env, id, { force: true, preferBrowser });
		return c.json({ result });
	})
	.post("/articles/:id/summarize", async (c) => {
		const id = c.req.param("id");
		const queryMode = c.req.query("mode")?.trim().toLowerCase();
		const body = await c.req
			.json<{ mode?: unknown }>()
			.catch(() => ({} as { mode?: unknown }));
		const rawMode = queryMode || (typeof body.mode === "string" ? body.mode.trim().toLowerCase() : "");
		const mode: ArticleSummarizeMode = rawMode === "deep" ? "deep" : "standard";
		try {
			const summary = await enrichArticleWithAi(c.env, id, { mode });
			return c.json({ summary });
		} catch (err) {
			return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
		}
	})
	.post("/articles/:id/translate", async (c) => {
		const id = c.req.param("id");
		const force = c.req.query("force") === "true";
		const accept = c.req.header("accept") || "";

		if (accept.includes("text/event-stream")) {
			return streamSSE(c, async (stream) => {
				try {
					const translation = await translateArticleBilingual(c.env, id, {
						force,
						onSegment: async (segment, index, total) => {
							await stream.writeSSE({
								event: "segment",
								data: JSON.stringify({ segment, index, total }),
							});
						},
					});
					await stream.writeSSE({
						event: "done",
						data: JSON.stringify(translation),
					});
				} catch (err) {
					await stream.writeSSE({
						event: "error",
						data: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
					});
				}
			});
		}

		try {
			const translation = await translateArticleBilingual(c.env, id, { force });
			return c.json({ translation });
		} catch (err) {
			return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
		}
	});
