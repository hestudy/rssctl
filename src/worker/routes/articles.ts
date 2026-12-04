import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { escapeHtmlText } from "../../shared/article-dom";
import type {
	AiContentType,
	AiMeta,
	ArticleDetail,
	ArticleReadSource,
	ArticleSortMode,
	ArticleSummarizeMode,
	ArticleSummary,
	ArticleTranslation,
	DedupCanonicalRef,
	DedupMatchReason,
	DedupSibling,
	DedupState,
	FeedTier,
	FulltextMode,
	SourceRole,
	TelemetryBatchItem,
} from "../../shared/types";
import { enrichArticleWithAi, translateArticleBilingual } from "../services/ai";
import { buildSignedImageProxyPath, isSafeHttpUrl } from "../services/crypto";
import {
	isAggregatorDiscussionUrl,
	promoteClusterCanonical,
	unmergeArticle,
} from "../services/dedup";
import { extractFulltextForArticle } from "../services/fulltext";
import {
	DEFAULT_SELF_HOSTS,
	decodeStrayHtmlEntities,
	extractRefOrigin,
	getPreviousProxySecret,
	mirrorArticleImagesToR2,
	normalizeImageTargetUrl,
	resolveDisplayIconUrl,
	rewriteHtmlImageProxyUrls,
} from "../services/image-proxy";
import { refreshSingleArticle, syncArticleMetadataAfterFulltext } from "../services/rss-fetcher";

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
	first_impressed_at?: number | null;
	read_dwell_sec?: number | null;
	outbound_clicked?: number | null;
	read_source?: string | null;
	canonical_url?: string | null;
	content_hash?: string | null;
	comments_url?: string | null;
	dedup_cluster_id?: string | null;
	canonical_article_id?: string | null;
	dedup_state?: string | null;
	dedup_sibling_count?: number | null;
	dedup_match_reason?: string | null;
	dedup_score?: number | null;
	word_count?: number | null;
	reading_time_min?: number | null;
	cover_image_url?: string | null;
	enclosure_url?: string | null;
	enclosure_type?: string | null;
	enclosure_duration?: number | null;
}

interface ClusterSiblingListRow {
	id: string;
	dedup_cluster_id: string;
	canonical_article_id: string | null;
	comments_url: string | null;
	feed_title: string;
	source_role: string | null;
}

interface ClusterSiblingDetailRow {
	id: string;
	feed_id: string;
	feed_title: string;
	feed_icon_url: string | null;
	source_role: string | null;
	url: string | null;
	comments_url: string | null;
	title: string;
	title_zh: string | null;
	published_at: number;
	fulltext_status: ArticleSummary["fulltext_status"];
	ai_score: number | null;
	dedup_match_reason: string | null;
	dedup_score: number | null;
	canonical_article_id: string | null;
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

const VALID_DEDUP_STATES = new Set<string>(["none", "canonical", "duplicate", "unmerged"]);
const VALID_DEDUP_MATCH_REASONS = new Set<string>([
	"exact_url",
	"canonical_link",
	"content_hash",
	"title_sim",
	"simhash",
	"semantic",
	"cross_lang_semantic",
	"manual",
]);
const VALID_SOURCE_ROLES = new Set<string>(["auto", "original", "aggregator"]);
const VALID_READ_SOURCES = new Set<string>([
	"open",
	"manual",
	"catchup",
	"mark_all",
	"digest",
	"auto_decay_seen",
	"auto_decay_ttl",
	"dislike",
	"mute",
]);

function safeParseReadSource(raw: string | null | undefined): ArticleReadSource | null {
	if (!raw) return null;
	const normalized = raw.trim().toLowerCase();
	return VALID_READ_SOURCES.has(normalized) ? (normalized as ArticleReadSource) : null;
}

function safeParseDedupState(raw: string | null | undefined): DedupState {
	if (raw && VALID_DEDUP_STATES.has(raw)) return raw as DedupState;
	return "none";
}

function safeParseDedupMatchReason(raw: string | null | undefined): DedupMatchReason | null {
	if (raw && VALID_DEDUP_MATCH_REASONS.has(raw)) return raw as DedupMatchReason;
	return null;
}

function safeParseSourceRole(raw: string | null | undefined): SourceRole {
	if (raw && VALID_SOURCE_ROLES.has(raw)) return raw as SourceRole;
	return "auto";
}

function chunkIds(ids: string[], size = 80): string[][] {
	const chunks: string[][] = [];
	for (let i = 0; i < ids.length; i += size) {
		chunks.push(ids.slice(i, i + size));
	}
	return chunks;
}

function pickBestCommentsUrl(
	candidates: Array<{ comments_url: string | null | undefined; source_role?: string | null }>,
): string | null {
	let fallback: string | null = null;
	for (const item of candidates) {
		const url = item.comments_url?.trim();
		if (!url) continue;
		if (item.source_role === "aggregator" || isAggregatorDiscussionUrl(url)) {
			return url;
		}
		if (!fallback) fallback = url;
	}
	return fallback;
}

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

async function resolveDisplayCoverImageUrl(
	coverUrl: string | null | undefined,
	articleUrl: string | null | undefined,
	secret: string | null | undefined,
	blockedHosts: string[],
): Promise<string | null> {
	if (!coverUrl) return null;
	let candidate = decodeStrayHtmlEntities(coverUrl.trim());
	if (!candidate) return null;
	if (candidate.startsWith("/api/image-proxy?") || candidate.startsWith("/api/cid-image?")) {
		return candidate;
	}
	if (candidate.startsWith("//")) {
		candidate = `https:${candidate}`;
	}
	if (!/^https?:\/\//i.test(candidate)) {
		if (!articleUrl) return null;
		try {
			candidate = new URL(candidate, articleUrl).toString();
		} catch {
			return null;
		}
	}
	if (!isSafeHttpUrl(candidate, blockedHosts)) {
		return null;
	}
	const normalized = normalizeImageTargetUrl(candidate);
	const trimmedSecret = secret?.trim();
	if (trimmedSecret) {
		return buildSignedImageProxyPath(normalized, trimmedSecret, extractRefOrigin(articleUrl));
	}
	return normalized;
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
		first_impressed_at: row.first_impressed_at ?? null,
		read_dwell_sec: typeof row.read_dwell_sec === "number" ? row.read_dwell_sec : 0,
		outbound_clicked: row.outbound_clicked === 1,
		read_source: safeParseReadSource(row.read_source),
		has_translation: Boolean(row.translation_r2_key),
		canonical_url: row.canonical_url ?? null,
		comments_url: row.comments_url ?? null,
		dedup_cluster_id: row.dedup_cluster_id ?? null,
		canonical_article_id: row.canonical_article_id ?? null,
		dedup_state: safeParseDedupState(row.dedup_state),
		dedup_sibling_count: Number(row.dedup_sibling_count ?? 0),
		dedup_match_reason: safeParseDedupMatchReason(row.dedup_match_reason),
		dedup_score: typeof row.dedup_score === "number" ? row.dedup_score : null,
		word_count: typeof row.word_count === "number" ? row.word_count : null,
		reading_time_min: typeof row.reading_time_min === "number" ? row.reading_time_min : null,
		cover_image_url: row.cover_image_url ?? null,
		enclosure_url: row.enclosure_url ?? null,
		enclosure_type: row.enclosure_type ?? null,
		enclosure_duration: typeof row.enclosure_duration === "number" ? row.enclosure_duration : null,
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
	includeDuplicates?: boolean;
	readSource?: string;
	windowDays?: number;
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

	const showDuplicates = params.view === "starred" || (Boolean(params.feedId) && Boolean(params.includeDuplicates));
	if (!showDuplicates) {
		where.push("a.canonical_article_id IS NULL");
	}

	if (params.windowDays === 3 || params.windowDays === 7) {
		const cutoff = Math.floor(Date.now() / 1000) - params.windowDays * 86400;
		where.push("a.published_at >= ?");
		binds.push(cutoff);
	}

	const isAutoDecayFilter = params.readSource === "auto_decay";
	if (isAutoDecayFilter) {
		where.push("a.read_source IN ('auto_decay_seen', 'auto_decay_ttl')");
		where.push("a.is_disliked = 0");
	} else if (params.view === "unread" || params.unreadOnly) {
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
		const includeDuplicates = c.req.query("includeDuplicates") === "true";
		const readSource = c.req.query("readSource")?.trim() || "";
		const rawWindowDays = Number(c.req.query("windowDays"));
		const windowDays = rawWindowDays === 3 || rawWindowDays === 7 ? rawWindowDays : 0;
		const sort: ArticleSortMode = c.req.query("sort") === "score" ? "score" : "latest";
		const limit = Math.min(100, Math.max(1, Number(c.req.query("limit")) || 40));
		const offset = Math.max(0, Number(c.req.query("offset")) || 0);

		const { joinFts, where, binds } = buildArticleFilterSql({
			view,
			feedId,
			folderId,
			q,
			unreadOnly,
			includeMuted,
			includeDuplicates,
			readSource,
			windowDays,
		});

		const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
		const orderBySql =
			sort === "score"
				? "ORDER BY COALESCE(a.ai_score_100, COALESCE(a.ai_score, 0) * 18) DESC, a.published_at DESC, a.id DESC"
				: readSource === "auto_decay"
					? "ORDER BY COALESCE(a.read_at, a.published_at) DESC, a.published_at DESC"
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

		const shouldCountHiddenDuplicates = Boolean(feedId) && !includeDuplicates;
		const hiddenDupPromise: Promise<number> = shouldCountHiddenDuplicates
			? view === "starred"
				? Promise.resolve(0)
				: (async () => {
						const dupFilter = buildArticleFilterSql({
							view,
							feedId,
							folderId,
							q,
							unreadOnly,
							includeMuted,
							includeDuplicates: true,
						});
						dupFilter.where.push("a.canonical_article_id IS NOT NULL");
						const dupSql = `
							SELECT COUNT(*) AS count
							FROM articles a
							JOIN feeds f ON f.id = a.feed_id
							${dupFilter.joinFts}
							WHERE ${dupFilter.where.join(" AND ")}
						`;
						const row = await c.env.DB.prepare(dupSql)
							.bind(...dupFilter.binds)
							.first<{ count: number }>();
						return Number(row?.count ?? 0);
					})()
			: Promise.resolve(0);

		const [{ results }, latestRow, keepAggSetting, hiddenDuplicateCount] = await Promise.all([
			c.env.DB.prepare(sql)
				.bind(...binds, limit, offset)
				.all<ArticleRow>(),
			c.env.DB.prepare("SELECT COALESCE(MAX(fetched_at), 0) AS latest FROM articles").first<{ latest: number }>(),
			c.env.DB.prepare("SELECT value FROM settings WHERE key = 'dedup_keep_aggregator_links'").first<{
				value: string;
			}>(),
			hiddenDupPromise,
		]);

		const keepAggregatorLinks = keepAggSetting?.value !== "false";

		// Batch query cluster siblings & canonical feed titles (zero N+1)
		const clusterIds = Array.from(
			new Set(
				results
					.map((r) => r.dedup_cluster_id)
					.filter((cid): cid is string => typeof cid === "string" && cid.length > 0),
			),
		);
		const canonicalIds = Array.from(
			new Set(
				results
					.map((r) => r.canonical_article_id)
					.filter((cid): cid is string => typeof cid === "string" && cid.length > 0),
			),
		);

		const clusterSiblingsMap = new Map<string, ClusterSiblingListRow[]>();
		const canonicalFeedTitleMap = new Map<string, string>();

		await Promise.all([
			(async () => {
				for (const chunk of chunkIds(clusterIds)) {
					const ph = chunk.map(() => "?").join(", ");
					const res = await c.env.DB.prepare(
						`SELECT a.id, a.dedup_cluster_id, a.canonical_article_id, a.comments_url,
						        f.title AS feed_title, f.source_role
						 FROM articles a
						 JOIN feeds f ON f.id = a.feed_id
						 WHERE a.dedup_cluster_id IN (${ph})
						 ORDER BY CASE WHEN a.canonical_article_id IS NULL THEN 0 ELSE 1 END ASC, a.published_at ASC`,
					)
						.bind(...chunk)
						.all<ClusterSiblingListRow>();
					for (const sib of res.results) {
						let list = clusterSiblingsMap.get(sib.dedup_cluster_id);
						if (!list) {
							list = [];
							clusterSiblingsMap.set(sib.dedup_cluster_id, list);
						}
						list.push(sib);
					}
				}
			})(),
			(async () => {
				for (const chunk of chunkIds(canonicalIds)) {
					const ph = chunk.map(() => "?").join(", ");
					const res = await c.env.DB.prepare(
						`SELECT a.id, f.title AS feed_title
						 FROM articles a
						 JOIN feeds f ON f.id = a.feed_id
						 WHERE a.id IN (${ph})`,
					)
						.bind(...chunk)
						.all<{ id: string; feed_title: string }>();
					for (const item of res.results) {
						canonicalFeedTitleMap.set(item.id, item.feed_title);
					}
				}
			})(),
		]);

		let listRequestHost = "";
		try {
			listRequestHost = new URL(c.req.url).hostname.toLowerCase();
		} catch {
			listRequestHost = "";
		}
		const listBlockedHosts = listRequestHost ? [listRequestHost, ...DEFAULT_SELF_HOSTS] : [...DEFAULT_SELF_HOSTS];

		const iconCache = new Map<string, Promise<string | null>>();
		const articles = await Promise.all(
			results.map(async (row) => {
				let iconPromise = iconCache.get(row.feed_id);
				if (!iconPromise) {
					iconPromise = resolveDisplayIconUrl(row.feed_icon_url, row.url, c.env.IMAGE_PROXY_SECRET);
					iconCache.set(row.feed_id, iconPromise);
				}
				const mapped = mapArticleRow(row);
				const [displayIconUrl, displayCoverUrl] = await Promise.all([
					iconPromise,
					resolveDisplayCoverImageUrl(row.cover_image_url, row.url, c.env.IMAGE_PROXY_SECRET, listBlockedHosts),
				]);
				mapped.feed_icon_url = displayIconUrl;
				mapped.cover_image_url = displayCoverUrl;

				const clusterMembers = row.dedup_cluster_id ? (clusterSiblingsMap.get(row.dedup_cluster_id) ?? []) : [];
				const siblingFeeds: string[] = [];
				const seenFeeds = new Set<string>();
				for (const member of clusterMembers) {
					if (member.id === row.id) continue;
					if (member.feed_title && !seenFeeds.has(member.feed_title)) {
						seenFeeds.add(member.feed_title);
						siblingFeeds.push(member.feed_title);
					}
				}
				mapped.dedup_sibling_feeds = siblingFeeds;
				mapped.dedup_comments_url = keepAggregatorLinks
					? clusterMembers.length > 0
						? pickBestCommentsUrl(clusterMembers)
						: (row.comments_url?.trim() || null)
					: null;
				mapped.canonical_feed_title = row.canonical_article_id
					? (canonicalFeedTitleMap.get(row.canonical_article_id) ?? null)
					: null;

				return mapped;
			}),
		);

		return c.json({
			articles,
			has_more: results.length === limit,
			synced_at: latestRow?.latest ?? 0,
			...(shouldCountHiddenDuplicates ? { hidden_duplicate_count: hiddenDuplicateCount } : {}),
		});
	})
	.get("/articles/updates", async (c) => {
		const since = Math.max(0, Math.floor(Number(c.req.query("since")) || 0));
		const view = c.req.query("view") || "all";
		const feedId = c.req.query("feedId");
		const folderId = c.req.query("folderId");
		const q = c.req.query("q")?.trim() || "";
		const unreadOnly = c.req.query("unreadOnly") === "true";
		const includeDuplicates = c.req.query("includeDuplicates") === "true";

		const { joinFts, where, binds } = buildArticleFilterSql({
			view,
			feedId,
			folderId,
			q,
			unreadOnly,
			includeDuplicates,
		});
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

		// Record first genuine open timestamp asynchronously (scoped strictly to the opened article.id)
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

		const [canonicalRow, clusterRows, keepAggSetting] = await Promise.all([
			row.canonical_article_id
				? c.env.DB.prepare(
						`SELECT a.*, f.title AS feed_title, f.type AS feed_type, f.tier AS feed_tier, f.icon_url AS feed_icon_url
						 FROM articles a
						 JOIN feeds f ON f.id = a.feed_id
						 WHERE a.id = ?`,
					)
						.bind(row.canonical_article_id)
						.first<ArticleRow>()
				: Promise.resolve(null),
			row.dedup_cluster_id
				? c.env.DB.prepare(
						`SELECT a.id, a.feed_id, f.title AS feed_title, f.icon_url AS feed_icon_url, f.source_role,
						        a.url, a.comments_url, a.title, a.title_zh, a.published_at, a.fulltext_status,
						        a.ai_score, a.dedup_match_reason, a.dedup_score, a.canonical_article_id
						 FROM articles a
						 JOIN feeds f ON f.id = a.feed_id
						 WHERE a.dedup_cluster_id = ?
						 ORDER BY CASE WHEN a.canonical_article_id IS NULL THEN 0 ELSE 1 END ASC, a.published_at ASC`,
					)
						.bind(row.dedup_cluster_id)
						.all<ClusterSiblingDetailRow>()
						.then((res) => res.results)
				: Promise.resolve([] as ClusterSiblingDetailRow[]),
			c.env.DB.prepare("SELECT value FROM settings WHERE key = 'dedup_keep_aggregator_links'").first<{
				value: string;
			}>(),
		]);

		const keepAggregatorLinks = keepAggSetting?.value !== "false";

		// Fallback to canonical's R2 body if duplicate skipped R2 put
		const effectiveContentR2Key = row.content_r2_key || canonicalRow?.content_r2_key || null;
		let contentHtml = `<p>${escapeHtmlText(row.excerpt)}</p>`;
		if (effectiveContentR2Key) {
			const obj = await c.env.BUCKET.get(effectiveContentR2Key);
			if (obj) contentHtml = await obj.text();
		}

		const mapped = mapArticleRow(row);
		if (canonicalRow) {
			if (mapped.word_count == null && typeof canonicalRow.word_count === "number") {
				mapped.word_count = canonicalRow.word_count;
			}
			if (mapped.reading_time_min == null && typeof canonicalRow.reading_time_min === "number") {
				mapped.reading_time_min = canonicalRow.reading_time_min;
			}
			if (!mapped.enclosure_url && canonicalRow.enclosure_url) {
				mapped.enclosure_url = canonicalRow.enclosure_url;
				mapped.enclosure_type = canonicalRow.enclosure_type ?? null;
				mapped.enclosure_duration =
					typeof canonicalRow.enclosure_duration === "number" ? canonicalRow.enclosure_duration : null;
			}
		}
		let aiReusedFromCanonical = false;
		let effectiveTranslationR2Key = row.translation_r2_key;

		// Hydrate AI summary & matching translation from canonical when viewing an un-enriched duplicate
		if (canonicalRow && row.ai_status !== "done" && canonicalRow.ai_status === "done") {
			mapped.ai_tldr = canonicalRow.ai_tldr;
			mapped.ai_points = safeParseArray(canonicalRow.ai_points_json);
			mapped.ai_tags = safeParseArray(canonicalRow.ai_tags_json);
			mapped.ai_score = canonicalRow.ai_score;
			mapped.ai_score_100 = typeof canonicalRow.ai_score_100 === "number" ? canonicalRow.ai_score_100 : null;
			mapped.ai_content_type = safeParseAiContentType(canonicalRow.ai_content_type);
			mapped.ai_meta = safeParseAiMeta(canonicalRow.ai_meta_json);
			mapped.title_zh = row.title_zh || canonicalRow.title_zh;
			mapped.ai_status = "done";
			aiReusedFromCanonical = true;

			if (
				!effectiveTranslationR2Key &&
				canonicalRow.translation_r2_key &&
				row.content_hash &&
				canonicalRow.content_hash &&
				row.content_hash === canonicalRow.content_hash
			) {
				effectiveTranslationR2Key = canonicalRow.translation_r2_key;
				mapped.has_translation = true;
			}
		}

		let requestHost = "";
		try {
			requestHost = new URL(c.req.url).hostname.toLowerCase();
		} catch {
			requestHost = "";
		}
		const blockedHosts = requestHost ? [requestHost, ...DEFAULT_SELF_HOSTS] : [...DEFAULT_SELF_HOSTS];

		const iconCache = new Map<string, Promise<string | null>>();
		const getDisplayIcon = (feedId: string, iconUrl: string | null, articleUrl: string | null) => {
			let pending = iconCache.get(feedId);
			if (!pending) {
				pending = resolveDisplayIconUrl(iconUrl, articleUrl, c.env.IMAGE_PROXY_SECRET);
				iconCache.set(feedId, pending);
			}
			return pending;
		};

		const [rewrittenHtml, displayIconUrl, displayCoverImageUrl, clusterSiblings] = await Promise.all([
			rewriteHtmlImageProxyUrls(contentHtml, {
				secret: c.env.IMAGE_PROXY_SECRET,
				previousSecret: getPreviousProxySecret(c.env),
				articleUrl: row.url || canonicalRow?.url || null,
				blockedHosts,
			}),
			getDisplayIcon(row.feed_id, row.feed_icon_url, row.url),
			resolveDisplayCoverImageUrl(
				row.cover_image_url || canonicalRow?.cover_image_url || null,
				row.url || canonicalRow?.url || null,
				c.env.IMAGE_PROXY_SECRET,
				blockedHosts,
			),
			Promise.all(
				clusterRows.map(async (s): Promise<DedupSibling> => ({
					id: s.id,
					feed_id: s.feed_id,
					feed_title: s.feed_title,
					feed_icon_url: await getDisplayIcon(s.feed_id, s.feed_icon_url, s.url),
					source_role: safeParseSourceRole(s.source_role),
					url: s.url,
					comments_url: s.comments_url ?? null,
					title: s.title,
					title_zh: s.title_zh,
					published_at: s.published_at,
					fulltext_status: s.fulltext_status,
					ai_score: s.ai_score,
					dedup_match_reason: safeParseDedupMatchReason(s.dedup_match_reason),
					dedup_score: typeof s.dedup_score === "number" ? s.dedup_score : null,
					is_canonical: s.canonical_article_id === null,
				})),
			),
		]);

		let translation: ArticleTranslation | null = null;
		if (effectiveTranslationR2Key) {
			const tObj = await c.env.BUCKET.get(effectiveTranslationR2Key);
			if (tObj) {
				try {
					translation = (await tObj.json()) as ArticleTranslation;
				} catch {
					translation = null;
				}
			}
		}

		const siblingFeeds: string[] = [];
		const seenFeeds = new Set<string>();
		for (const s of clusterSiblings) {
			if (s.id === row.id) continue;
			if (s.feed_title && !seenFeeds.has(s.feed_title)) {
				seenFeeds.add(s.feed_title);
				siblingFeeds.push(s.feed_title);
			}
		}

		const canonicalArticle: DedupCanonicalRef | null = canonicalRow
			? {
					id: canonicalRow.id,
					feed_id: canonicalRow.feed_id,
					feed_title: canonicalRow.feed_title,
					title: canonicalRow.title,
					title_zh: canonicalRow.title_zh,
				}
			: null;

		mapped.dedup_sibling_feeds = siblingFeeds;
		mapped.dedup_comments_url = keepAggregatorLinks
			? clusterSiblings.length > 0
				? pickBestCommentsUrl(clusterSiblings)
				: (row.comments_url?.trim() || null)
			: null;
		mapped.canonical_feed_title = canonicalRow?.feed_title ?? null;

		const detail: ArticleDetail = {
			...mapped,
			feed_icon_url: displayIconUrl,
			cover_image_url: displayCoverImageUrl,
			content_html: rewrittenHtml,
			translation,
			cluster_siblings: clusterSiblings,
			canonical_article: canonicalArticle,
			...(aiReusedFromCanonical ? { ai_reused_from_canonical: true } : {}),
		};

		return c.json({ article: detail });
	})
	.post("/telemetry/batch", async (c) => {
		const body = await c.req
			.json<{ items?: TelemetryBatchItem[] }>()
			.catch(() => ({} as { items?: TelemetryBatchItem[] }));
		const rawItems = Array.isArray(body.items) ? body.items : [];
		if (rawItems.length === 0) {
			return c.json({ ok: true, updated: 0 });
		}

		const now = Math.floor(Date.now() / 1000);
		const merged = new Map<
			string,
			{ articleId: string; impressedAt: number | null; dwellSec: number; outboundClicked: number }
		>();

		for (const item of rawItems) {
			if (!item || typeof item.articleId !== "string") continue;
			const articleId = item.articleId.trim();
			if (!articleId || articleId.length > 128) continue;

			const impressedAt =
				typeof item.impressedAt === "number" && Number.isFinite(item.impressedAt) && item.impressedAt > 0
					? Math.min(now + 60, Math.floor(item.impressedAt))
					: null;
			const dwellSec =
				typeof item.dwellSec === "number" && Number.isFinite(item.dwellSec) && item.dwellSec > 0
					? Math.min(3600, Math.floor(item.dwellSec))
					: 0;
			const outboundClicked = item.outboundClicked ? 1 : 0;

			if (impressedAt === null && dwellSec === 0 && outboundClicked === 0) continue;

			const prev = merged.get(articleId);
			if (!prev) {
				if (merged.size >= 50) break;
				merged.set(articleId, { articleId, impressedAt, dwellSec, outboundClicked });
			} else {
				if (impressedAt !== null) {
					prev.impressedAt = prev.impressedAt === null ? impressedAt : Math.min(prev.impressedAt, impressedAt);
				}
				prev.dwellSec = Math.max(prev.dwellSec, dwellSec);
				prev.outboundClicked = Math.max(prev.outboundClicked, outboundClicked);
			}
		}

		const items = Array.from(merged.values());
		if (items.length === 0) {
			return c.json({ ok: true, updated: 0 });
		}

		const statements = items.map((item) =>
			c.env.DB.prepare(
				`UPDATE articles
				 SET first_impressed_at = COALESCE(first_impressed_at, ?),
				     read_dwell_sec = MAX(read_dwell_sec, ?),
				     outbound_clicked = MAX(outbound_clicked, ?)
				 WHERE id = ?`,
			).bind(item.impressedAt, item.dwellSec, item.outboundClicked, item.articleId),
		);

		for (let i = 0; i < statements.length; i += 80) {
			await c.env.DB.batch(statements.slice(i, i + 80));
		}

		return c.json({ ok: true, updated: items.length });
	})
	.patch("/articles/:id", async (c) => {
		const id = c.req.param("id");
		const body = await c.req
			.json<{ is_read?: boolean; is_starred?: boolean; is_disliked?: boolean; read_source?: ArticleReadSource }>()
			.catch(() => ({} as Record<string, never>));

		const now = Math.floor(Date.now() / 1000);
		const sets: string[] = [];
		const vals: unknown[] = [];
		const requestedReadSource = safeParseReadSource(body.read_source);
		let siblingReadSourceExpr: { sql: string; binds: unknown[] } | null = null;

		if (typeof body.is_read === "boolean") {
			sets.push("is_read = ?", "read_at = ?");
			vals.push(body.is_read ? 1 : 0, body.is_read ? now : null);
			if (body.is_read) {
				const resolvedSource = requestedReadSource ?? (body.is_disliked ? "dislike" : "manual");
				sets.push("read_source = ?");
				vals.push(resolvedSource);
				siblingReadSourceExpr = { sql: "is_read = ?, read_at = ?, read_source = ?", binds: [1, now, resolvedSource] };
			} else {
				sets.push("read_source = NULL");
				siblingReadSourceExpr = { sql: "is_read = ?, read_at = ?, read_source = NULL", binds: [0, null] };
			}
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
					sets.push("is_read = 1", "read_at = COALESCE(read_at, ?)", "read_source = 'dislike'");
					vals.push(now);
				}
			}
		}

		if (sets.length > 0) {
			const needsClusterSync = typeof body.is_read === "boolean" || body.is_disliked === true;
			const existing = needsClusterSync
				? await c.env.DB.prepare("SELECT dedup_cluster_id FROM articles WHERE id = ?")
						.bind(id)
						.first<{ dedup_cluster_id: string | null }>()
				: null;

			const statements: D1PreparedStatement[] = [
				c.env.DB.prepare(`UPDATE articles SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id),
			];

			if (existing?.dedup_cluster_id) {
				if (siblingReadSourceExpr) {
					statements.push(
						c.env.DB.prepare(
							`UPDATE articles SET ${siblingReadSourceExpr.sql} WHERE dedup_cluster_id = ? AND id != ?`,
						).bind(...siblingReadSourceExpr.binds, existing.dedup_cluster_id, id),
					);
				} else if (body.is_disliked === true) {
					// Dislike stays scoped to target feed's article, while siblings in cluster are marked read
					statements.push(
						c.env.DB.prepare(
							"UPDATE articles SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'dislike') WHERE dedup_cluster_id = ? AND id != ?",
						).bind(now, existing.dedup_cluster_id, id),
					);
				}
			}

			if (statements.length === 1) {
				await statements[0].run();
			} else {
				await c.env.DB.batch(statements);
			}
		}

		// Pin starred article images in R2 (`images/pinned/`) so starred archive never suffers image rot
		if (body.is_starred === true) {
			c.executionCtx.waitUntil(
				(async () => {
					const row = await c.env.DB.prepare(
						"SELECT content_r2_key, url, canonical_article_id FROM articles WHERE id = ?",
					)
						.bind(id)
						.first<{ content_r2_key: string | null; url: string | null; canonical_article_id: string | null }>();
					if (!row) return;
					let r2Key = row.content_r2_key;
					if (!r2Key && row.canonical_article_id) {
						const canon = await c.env.DB.prepare("SELECT content_r2_key FROM articles WHERE id = ?")
							.bind(row.canonical_article_id)
							.first<{ content_r2_key: string | null }>();
						r2Key = canon?.content_r2_key ?? null;
					}
					if (!r2Key) return;
					const obj = await c.env.BUCKET.get(r2Key);
					if (!obj) return;
					const html = await obj.text();
					await mirrorArticleImagesToR2(c.env, {
						html,
						articleUrl: row.url,
						pin: true,
						maxImages: 30,
					});
				})().catch(() => {}),
			);
		}

		return c.json({ ok: true });
	})
	.post("/articles/mark-all-read", async (c) => {
		const body = await c.req
			.json<{
				feedId?: string;
				folderId?: string;
				view?: string;
				articleIds?: string[];
				readSource?: "catchup" | "mark_all";
			}>()
			.catch(() => ({} as Record<string, never>));
		const now = Math.floor(Date.now() / 1000);

		if (Array.isArray(body.articleIds) && body.articleIds.length > 0) {
			const targetIds = Array.from(
				new Set(
					body.articleIds
						.filter((id): id is string => typeof id === "string")
						.map((id) => id.trim())
						.filter((id) => id.length > 0),
				),
			).slice(0, 500);
			if (targetIds.length === 0) {
				return c.json({ ok: true, updated: 0 });
			}
			const source = body.readSource === "mark_all" ? "mark_all" : "catchup";
			let updated = 0;
			for (const chunk of chunkIds(targetIds)) {
				const ph = chunk.map(() => "?").join(", ");
				const [siblingRes, mainRes] = await c.env.DB.batch([
					c.env.DB.prepare(
						`UPDATE articles
						 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, ?)
						 WHERE is_read = 0
						   AND dedup_cluster_id IN (
						     SELECT dedup_cluster_id FROM articles
						     WHERE id IN (${ph}) AND dedup_cluster_id IS NOT NULL
						   )`,
					).bind(now, source, ...chunk),
					c.env.DB.prepare(
						`UPDATE articles
						 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, ?)
						 WHERE is_read = 0 AND id IN (${ph})`,
					).bind(now, source, ...chunk),
				]);
				updated += (mainRes.meta?.changes ?? 0) + (siblingRes.meta?.changes ?? 0);
			}
			return c.json({ ok: true, updated });
		}

		if (body.feedId) {
			// Mark siblings of clusters whose canonical belongs to this feed, plus all rows in this feed.
			// Do NOT mark another feed's canonical read when clearing this feed's folded duplicates.
			await c.env.DB.batch([
				c.env.DB.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'mark_all')
					 WHERE is_read = 0
					   AND canonical_article_id IS NOT NULL
					   AND dedup_cluster_id IN (
					     SELECT dedup_cluster_id FROM articles
					     WHERE feed_id = ? AND canonical_article_id IS NULL AND dedup_cluster_id IS NOT NULL
					   )`,
				).bind(now, body.feedId),
				c.env.DB.prepare(
					"UPDATE articles SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'mark_all') WHERE feed_id = ? AND is_read = 0",
				).bind(now, body.feedId),
			]);
		} else if (body.folderId) {
			await c.env.DB.batch([
				c.env.DB.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'mark_all')
					 WHERE is_read = 0
					   AND dedup_cluster_id IN (
					     SELECT dedup_cluster_id FROM articles
					     WHERE is_read = 0
					       AND canonical_article_id IS NULL
					       AND dedup_cluster_id IS NOT NULL
					       AND feed_id IN (SELECT id FROM feeds WHERE folder_id = ?)
					   )`,
				).bind(now, body.folderId),
				c.env.DB.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'mark_all')
					 WHERE is_read = 0
					   AND canonical_article_id IS NULL
					   AND feed_id IN (SELECT id FROM feeds WHERE folder_id = ?)`,
				).bind(now, body.folderId),
			]);
		} else if (body.view === "newsletters") {
			await c.env.DB.batch([
				c.env.DB.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'mark_all')
					 WHERE is_read = 0
					   AND dedup_cluster_id IN (
					     SELECT dedup_cluster_id FROM articles
					     WHERE is_read = 0
					       AND canonical_article_id IS NULL
					       AND dedup_cluster_id IS NOT NULL
					       AND feed_id IN (SELECT id FROM feeds WHERE type = 'newsletter')
					   )`,
				).bind(now),
				c.env.DB.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'mark_all')
					 WHERE is_read = 0
					   AND canonical_article_id IS NULL
					   AND feed_id IN (SELECT id FROM feeds WHERE type = 'newsletter')`,
				).bind(now),
			]);
		} else if (body.view === "high-score") {
			await c.env.DB.batch([
				c.env.DB.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'mark_all')
					 WHERE is_read = 0
					   AND dedup_cluster_id IN (
					     SELECT dedup_cluster_id FROM articles
					     WHERE is_read = 0
					       AND canonical_article_id IS NULL
					       AND is_muted = 0
					       AND is_disliked = 0
					       AND (ai_score >= 4 OR is_boosted = 1)
					       AND dedup_cluster_id IS NOT NULL
					   )`,
				).bind(now),
				c.env.DB.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'mark_all')
					 WHERE is_read = 0
					   AND canonical_article_id IS NULL
					   AND is_muted = 0
					   AND is_disliked = 0
					   AND (ai_score >= 4 OR is_boosted = 1)`,
				).bind(now),
			]);
		} else {
			await c.env.DB.prepare(
				"UPDATE articles SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, 'mark_all') WHERE is_read = 0",
			)
				.bind(now)
				.run();
		}

		return c.json({ ok: true });
	})
	.post("/articles/:id/unmerge", async (c) => {
		const id = c.req.param("id");
		const body = await c.req
			.json<{ restoreUnread?: boolean; triggerPipeline?: boolean }>()
			.catch(() => ({} as { restoreUnread?: boolean; triggerPipeline?: boolean }));

		const article = await c.env.DB.prepare(
			`SELECT a.id, a.feed_id, a.ai_status, f.ai_summary_enabled, f.fulltext_mode
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.id = ?`,
		)
			.bind(id)
			.first<{
				id: string;
				feed_id: string;
				ai_status: ArticleSummary["ai_status"];
				ai_summary_enabled: number;
				fulltext_mode: FulltextMode;
			}>();

		if (!article) return c.json({ error: "文章不存在" }, 404);

		const result = await unmergeArticle(c.env, id, {
			markUnread: Boolean(body.restoreUnread),
		});

		if (result.unmerged && body.triggerPipeline) {
			const canRunAi = article.ai_summary_enabled === 1;
			const canRunFulltext = article.fulltext_mode !== "off";
			if (canRunAi && article.ai_status === "skipped") {
				await c.env.DB.prepare("UPDATE articles SET ai_status = 'pending', semantic_state = 0 WHERE id = ?")
					.bind(id)
					.run();
			}
			if ((canRunAi || canRunFulltext) && c.env.ARTICLE_PIPELINE) {
				try {
					const now = Math.floor(Date.now() / 1000);
					await c.env.ARTICLE_PIPELINE.create({
						id: `art-unmerge-${id.slice(0, 18)}-${now}`,
						params: {
							articleId: id,
							feedId: article.feed_id,
						},
					});
				} catch {
					// Fallback: ai_status='pending' above lets scheduled cron pick it up
				}
			}
		}

		return c.json({ ok: true, result });
	})
	.post("/articles/:id/promote", async (c) => {
		const id = c.req.param("id");
		const exists = await c.env.DB.prepare("SELECT id FROM articles WHERE id = ?")
			.bind(id)
			.first<{ id: string }>();
		if (!exists) return c.json({ error: "文章不存在" }, 404);

		const result = await promoteClusterCanonical(c.env, id, { force: true });
		return c.json({ ok: true, result });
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
		if (result.updated) {
			await syncArticleMetadataAfterFulltext(c.env, id, { byline: result.byline }).catch(() => {});
		}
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
