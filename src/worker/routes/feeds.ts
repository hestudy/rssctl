import { Hono } from "hono";
import type { DedupMode, Feed, FeedTier, FilterRule, Folder, FulltextMode, SourceRole } from "../../shared/types";
import { isSafeHttpUrl } from "../services/crypto";
import { repairClustersBeforeFeedDelete } from "../services/dedup";
import { resolveDisplayIconUrl } from "../services/image-proxy";
import {
	applyFilterRulesToRecentArticles,
	isValidRuleAction,
	isValidRuleField,
	isValidRuleMatchType,
	isValidRuleScope,
	validateRulePattern,
} from "../services/filter-rules";
import { countActionableFeedHealth, getFeedHealthReport, invalidateFeedHealthCountCache } from "../services/maintenance";
import {
	clampFetchIntervalMin,
	generateOpml,
	parseOpml,
	refreshDueFeeds,
	refreshFeed,
	refreshFeedsBatch,
} from "../services/rss-fetcher";
import { getAppSettings } from "../services/settings";

const VALID_TIERS = new Set<string>(["core", "normal", "filter"]);
function isValidTier(val: unknown): val is FeedTier {
	return typeof val === "string" && VALID_TIERS.has(val);
}

const VALID_DEDUP_MODES = new Set<string>(["inherit", "enabled", "disabled"]);
function isValidDedupMode(val: unknown): val is DedupMode {
	return typeof val === "string" && VALID_DEDUP_MODES.has(val);
}

const VALID_SOURCE_ROLES = new Set<string>(["auto", "original", "aggregator"]);
function isValidSourceRole(val: unknown): val is SourceRole {
	return typeof val === "string" && VALID_SOURCE_ROLES.has(val);
}

const FAST_NEWS_FOLDER_PATTERN = /(时讯|快讯|论坛|热点|社交|推特|bluesky|breaking|newsflash|forum|social)/i;

export function isFastNewsFolderName(folderName: string | null | undefined): boolean {
	if (!folderName) return false;
	return FAST_NEWS_FOLDER_PATTERN.test(folderName);
}

export interface FeedUnreadRow {
	feed_id: string;
	raw_unread: number;
	high_score_unread: number;
}

export interface FeedScalarStats {
	total: number;
	starred: number;
	latest_fetched_at: number;
	health_action_count?: number;
	auto_archived_recent_count?: number;
}

/**
 * Merges pre-aggregated per-feed unread counts into feed rows and derives inbox counters
 * without correlated subqueries.
 */
export function mergeFeedsWithUnreadCounts(
	feeds: Feed[],
	unreadRows: FeedUnreadRow[],
	stats: FeedScalarStats,
): {
	feeds: Feed[];
	counts: {
		total: number;
		unread: number;
		starred: number;
		high_score_unread: number;
		newsletter_unread: number;
		latest_fetched_at: number;
		health_action_count?: number;
		auto_archived_recent_count?: number;
	};
} {
	const unreadMap = new Map<string, FeedUnreadRow>();
	for (const row of unreadRows) {
		unreadMap.set(row.feed_id, row);
	}

	let unread = 0;
	let highScoreUnreadTotal = 0;
	let newsletterUnread = 0;

	const enrichedFeeds = feeds.map((feed) => {
		const row = unreadMap.get(feed.id);
		const rawUnread = Number(row?.raw_unread ?? 0);
		const highScoreUnread = Number(row?.high_score_unread ?? 0);
		const unreadCount = feed.tier === "filter" ? highScoreUnread : rawUnread;

		unread += unreadCount;
		highScoreUnreadTotal += highScoreUnread;
		if (feed.type === "newsletter") {
			newsletterUnread += rawUnread;
		}

		return {
			...feed,
			unread_count: unreadCount,
		};
	});

	return {
		feeds: enrichedFeeds,
		counts: {
			total: Number(stats.total ?? 0),
			unread,
			starred: Number(stats.starred ?? 0),
			high_score_unread: highScoreUnreadTotal,
			newsletter_unread: newsletterUnread,
			latest_fetched_at: Number(stats.latest_fetched_at ?? 0),
			...(stats.health_action_count !== undefined
				? { health_action_count: Number(stats.health_action_count) }
				: {}),
			...(stats.auto_archived_recent_count !== undefined
				? { auto_archived_recent_count: Number(stats.auto_archived_recent_count) }
				: {}),
		},
	};
}

export const feedsRoutes = new Hono<{ Bindings: Env }>()
	.get("/folders", async (c) => {
		const { results } = await c.env.DB.prepare(
			`SELECT fo.*,
				COALESCE(agg.unread_count, 0) AS unread_count
			 FROM folders fo
			 LEFT JOIN (
				SELECT
					f.folder_id,
					SUM(CASE WHEN f.tier != 'filter' THEN u.raw_unread ELSE u.high_score_unread END) AS unread_count
				FROM feeds f
				JOIN (
					SELECT
						feed_id,
						COUNT(*) AS raw_unread,
						SUM(CASE WHEN is_boosted = 1 OR ai_score >= 4 THEN 1 ELSE 0 END) AS high_score_unread
					FROM articles
					WHERE is_read = 0 AND is_muted = 0 AND is_disliked = 0 AND canonical_article_id IS NULL
					GROUP BY feed_id
				) u ON u.feed_id = f.id
				WHERE f.folder_id IS NOT NULL
				GROUP BY f.folder_id
			 ) agg ON agg.folder_id = fo.id
			 ORDER BY fo.sort_order ASC, fo.name ASC`,
		).all<Folder>();
		return c.json({ folders: results });
	})
	.post("/folders", async (c) => {
		const body = await c.req.json<{ name?: string }>().catch(() => ({ name: "" }));
		const name = body.name?.trim();
		if (!name) return c.json({ error: "文件夹名称不能为空" }, 400);

		const id = crypto.randomUUID();
		try {
			await c.env.DB.prepare("INSERT INTO folders (id, name, sort_order) VALUES (?, ?, 50)")
				.bind(id, name)
				.run();
		} catch {
			return c.json({ error: "文件夹已存在" }, 409);
		}
		const folder = await c.env.DB.prepare("SELECT * FROM folders WHERE id = ?").bind(id).first<Folder>();
		return c.json({ folder }, 201);
	})
	.patch("/folders/:id/policy", async (c) => {
		const id = c.req.param("id");
		const body = await c.req
			.json<{
				tier?: FeedTier;
				fulltext_mode?: FulltextMode;
				ai_summary_enabled?: boolean;
				auto_translate?: boolean;
				fetch_interval_min?: number;
				dedup_mode?: DedupMode;
				source_role?: SourceRole;
			}>()
			.catch(() => ({} as Record<string, never>));

		const folder = await c.env.DB.prepare("SELECT id, name FROM folders WHERE id = ?")
			.bind(id)
			.first<{ id: string; name: string }>();
		if (!folder) return c.json({ error: "文件夹不存在" }, 404);

		const now = Math.floor(Date.now() / 1000);
		const fields: string[] = [];
		const values: unknown[] = [];

		if (isValidTier(body.tier)) {
			fields.push("tier = ?");
			values.push(body.tier);
		}
		if (body.fulltext_mode && ["auto", "always", "browser", "off"].includes(body.fulltext_mode)) {
			fields.push("fulltext_mode = ?");
			values.push(body.fulltext_mode);
		}
		if (typeof body.ai_summary_enabled === "boolean") {
			fields.push("ai_summary_enabled = ?");
			values.push(body.ai_summary_enabled ? 1 : 0);
		}
		if (typeof body.auto_translate === "boolean") {
			fields.push("auto_translate = ?");
			values.push(body.auto_translate ? 1 : 0);
		}
		if (isValidDedupMode(body.dedup_mode)) {
			fields.push("dedup_mode = ?");
			values.push(body.dedup_mode);
		}
		if (isValidSourceRole(body.source_role)) {
			fields.push("source_role = ?");
			values.push(body.source_role);
		}
		if (typeof body.fetch_interval_min === "number" && Number.isFinite(body.fetch_interval_min)) {
			const intervalMin = clampFetchIntervalMin(body.fetch_interval_min, 30);
			const maxNextFetchAt = now + intervalMin * 60;
			fields.push("fetch_interval_min = ?");
			values.push(intervalMin);
			fields.push("next_fetch_at = CASE WHEN next_fetch_at > ? THEN ? ELSE next_fetch_at END");
			values.push(maxNextFetchAt, maxNextFetchAt);
		}

		if (fields.length === 0) {
			return c.json({ error: "请至少提供一项策略配置" }, 400);
		}

		fields.push("updated_at = ?");
		values.push(now, id);

		const res = await c.env.DB.prepare(`UPDATE feeds SET ${fields.join(", ")} WHERE folder_id = ?`)
			.bind(...values)
			.run();

		// When disabling auto AI summary for a folder, mark remaining pending articles as skipped
		if (body.ai_summary_enabled === false) {
			await c.env.DB.prepare(
				`UPDATE articles SET ai_status = 'skipped'
				 WHERE ai_status = 'pending' AND feed_id IN (SELECT id FROM feeds WHERE folder_id = ?)`,
			)
				.bind(id)
				.run();
		}

		await invalidateFeedHealthCountCache(c.env.DB);
		return c.json({ ok: true, updatedFeeds: res.meta?.changes ?? 0 });
	})
	.delete("/folders/:id", async (c) => {
		const id = c.req.param("id");
		await c.env.DB.prepare("DELETE FROM folders WHERE id = ?").bind(id).run();
		return c.json({ ok: true });
	})
	.get("/feeds", async (c) => {
		const recentCutoff = Math.floor(Date.now() / 1000) - 7 * 86400;
		const totalPromise = c.env.DB.prepare("SELECT value AS cnt FROM stats_counters WHERE key = 'canonical_unmuted'")
			.first<{ cnt: number }>()
			.then((row) =>
				row !== null && row !== undefined
					? Number(row.cnt)
					: c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM articles WHERE is_muted = 0 AND canonical_article_id IS NULL")
							.first<{ cnt: number }>()
							.then((fallback) => Number(fallback?.cnt ?? 0)),
			)
			.catch(() =>
				c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM articles WHERE is_muted = 0 AND canonical_article_id IS NULL")
					.first<{ cnt: number }>()
					.then((fallback) => Number(fallback?.cnt ?? 0)),
			);

		const [[feedsRes, unreadRes, starredRes, latestRes], total, autoArchivedRow, healthActionCount] =
			await Promise.all([
				c.env.DB.batch([
					c.env.DB.prepare(
						`SELECT * FROM feeds
						 ORDER BY type ASC, CASE tier WHEN 'core' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC, title COLLATE NOCASE ASC`,
					),
					c.env.DB.prepare(
						`SELECT
							feed_id,
							COUNT(*) AS raw_unread,
							SUM(CASE WHEN is_boosted = 1 OR ai_score >= 4 THEN 1 ELSE 0 END) AS high_score_unread
						 FROM articles
						 WHERE is_read = 0 AND is_muted = 0 AND is_disliked = 0 AND canonical_article_id IS NULL
						 GROUP BY feed_id`,
					),
					c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM articles WHERE is_starred = 1 AND is_muted = 0"),
					c.env.DB.prepare("SELECT COALESCE(MAX(fetched_at), 0) AS latest FROM articles"),
				]),
				totalPromise,
				c.env.DB.prepare(
					`SELECT COUNT(*) AS cnt
					 FROM articles
					 WHERE canonical_article_id IS NULL
					   AND is_muted = 0
					   AND read_source IS NOT NULL
					   AND read_source IN ('auto_decay_seen', 'auto_decay_ttl')
					   AND read_at >= ?`,
				)
					.bind(recentCutoff)
					.first<{ cnt: number }>()
					.catch(() => null),
				countActionableFeedHealth(c.env, 30).catch(() => 0),
			]);

		const feeds = (feedsRes.results ?? []) as Feed[];
		const unreadRows = (unreadRes.results ?? []) as FeedUnreadRow[];
		const starred = Number(((starredRes.results?.[0] as { cnt?: number } | undefined)?.cnt) ?? 0);
		const latest_fetched_at = Number(((latestRes.results?.[0] as { latest?: number } | undefined)?.latest) ?? 0);
		const auto_archived_recent_count = Number(autoArchivedRow?.cnt ?? 0);

		const merged = mergeFeedsWithUnreadCounts(feeds, unreadRows, {
			total,
			starred,
			latest_fetched_at,
			health_action_count: healthActionCount,
			auto_archived_recent_count,
		});
		const feedsWithIcons = await Promise.all(
			merged.feeds.map(async (f) => ({
				...f,
				icon_url: await resolveDisplayIconUrl(f.icon_url, f.site_url || f.feed_url, c.env.IMAGE_PROXY_SECRET),
			})),
		);

		return c.json({
			...merged,
			feeds: feedsWithIcons,
		});
	})
	.get("/feeds/health", async (c) => {
		const days = Number(c.req.query("days")) || 30;
		const report = await getFeedHealthReport(c.env, days);
		const feedsWithIcons = await Promise.all(
			report.feeds.map(async (f) => ({
				...f,
				icon_url: await resolveDisplayIconUrl(f.icon_url, f.feed_url, c.env.IMAGE_PROXY_SECRET),
			})),
		);
		return c.json({
			...report,
			feeds: feedsWithIcons,
		});
	})
	.post("/feeds", async (c) => {
		const body = await c.req
			.json<{
				feed_url?: string;
				title?: string;
				folder_id?: string | null;
				tier?: FeedTier;
				fulltext_mode?: FulltextMode;
				ai_summary_enabled?: boolean;
				auto_translate?: boolean;
				fetch_interval_min?: number;
				dedup_mode?: DedupMode;
				source_role?: SourceRole;
			}>()
			.catch(() => ({} as Record<string, never>));

		const feedUrl = body.feed_url?.trim();
		if (!feedUrl || !isSafeHttpUrl(feedUrl)) {
			return c.json({ error: "请提供合法的 http/https RSS 订阅地址" }, 400);
		}

		const existing = await c.env.DB.prepare("SELECT id FROM feeds WHERE feed_url = ?")
			.bind(feedUrl)
			.first<{ id: string }>();
		if (existing) {
			return c.json({ error: "该订阅源已存在", feedId: existing.id }, 409);
		}

		const settings = await getAppSettings(c.env);
		const id = crypto.randomUUID();
		const now = Math.floor(Date.now() / 1000);
		const fulltextMode: FulltextMode = body.fulltext_mode || settings.default_fulltext_mode || "auto";

		let defaultInterval = 30;
		if (body.folder_id) {
			const folder = await c.env.DB.prepare("SELECT name FROM folders WHERE id = ?")
				.bind(body.folder_id)
				.first<{ name: string }>();
			if (isFastNewsFolderName(folder?.name)) {
				defaultInterval = 10;
			}
		}
		const fetchIntervalMin = clampFetchIntervalMin(body.fetch_interval_min, defaultInterval);
		const tier: FeedTier = isValidTier(body.tier) ? body.tier : "normal";
		const dedupMode: DedupMode = isValidDedupMode(body.dedup_mode) ? body.dedup_mode : "inherit";
		const sourceRole: SourceRole = isValidSourceRole(body.source_role) ? body.source_role : "auto";

		await c.env.DB.prepare(
			`INSERT INTO feeds (
				id, folder_id, type, title, feed_url, tier, fulltext_mode,
				ai_summary_enabled, auto_translate, dedup_mode, source_role,
				fetch_interval_min, next_fetch_at, created_at, updated_at
			) VALUES (?, ?, 'rss', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(
				id,
				body.folder_id || null,
				body.title?.trim() || feedUrl,
				feedUrl,
				tier,
				fulltextMode,
				body.ai_summary_enabled === false ? 0 : 1,
				body.auto_translate ? 1 : 0,
				dedupMode,
				sourceRole,
				fetchIntervalMin,
				now,
				now,
				now,
			)
			.run();

		const created = await c.env.DB.prepare("SELECT * FROM feeds WHERE id = ?").bind(id).first<Feed>();
		if (!created) return c.json({ error: "创建订阅源失败" }, 500);

		const refreshResult = await refreshFeed(c.env, created);
		const updated = await c.env.DB.prepare("SELECT * FROM feeds WHERE id = ?").bind(id).first<Feed>();
		const displayFeed = updated
			? {
					...updated,
					icon_url: await resolveDisplayIconUrl(
						updated.icon_url,
						updated.site_url || updated.feed_url,
						c.env.IMAGE_PROXY_SECRET,
					),
				}
			: updated;

		await invalidateFeedHealthCountCache(c.env.DB);
		return c.json({ feed: displayFeed, refresh: refreshResult }, 201);
	})
	.patch("/feeds/:id", async (c) => {
		const id = c.req.param("id");
		const body = await c.req
			.json<{
				title?: string;
				folder_id?: string | null;
				tier?: FeedTier;
				fulltext_mode?: FulltextMode;
				ai_summary_enabled?: boolean;
				auto_translate?: boolean;
				is_paused?: boolean;
				fetch_interval_min?: number;
				dedup_mode?: DedupMode;
				source_role?: SourceRole;
			}>()
			.catch(() => ({} as Record<string, never>));

		const fields: string[] = [];
		const values: unknown[] = [];

		if (typeof body.title === "string" && body.title.trim()) {
			fields.push("title = ?");
			values.push(body.title.trim());
		}
		if (body.folder_id !== undefined) {
			fields.push("folder_id = ?");
			values.push(body.folder_id || null);
		}
		if (isValidTier(body.tier)) {
			fields.push("tier = ?");
			values.push(body.tier);
		}
		if (body.fulltext_mode && ["auto", "always", "browser", "off"].includes(body.fulltext_mode)) {
			fields.push("fulltext_mode = ?");
			values.push(body.fulltext_mode);
		}
		if (typeof body.ai_summary_enabled === "boolean") {
			fields.push("ai_summary_enabled = ?");
			values.push(body.ai_summary_enabled ? 1 : 0);
		}
		if (typeof body.auto_translate === "boolean") {
			fields.push("auto_translate = ?");
			values.push(body.auto_translate ? 1 : 0);
		}
		if (typeof body.is_paused === "boolean") {
			fields.push("is_paused = ?");
			values.push(body.is_paused ? 1 : 0);
		}
		if (isValidDedupMode(body.dedup_mode)) {
			fields.push("dedup_mode = ?");
			values.push(body.dedup_mode);
		}
		if (isValidSourceRole(body.source_role)) {
			fields.push("source_role = ?");
			values.push(body.source_role);
		}
		const now = Math.floor(Date.now() / 1000);
		if (typeof body.fetch_interval_min === "number" && Number.isFinite(body.fetch_interval_min)) {
			const intervalMin = clampFetchIntervalMin(body.fetch_interval_min, 30);
			const maxNextFetchAt = now + intervalMin * 60;
			fields.push("fetch_interval_min = ?");
			values.push(intervalMin);
			fields.push("next_fetch_at = CASE WHEN next_fetch_at > ? THEN ? ELSE next_fetch_at END");
			values.push(maxNextFetchAt, maxNextFetchAt);
		}

		if (fields.length > 0) {
			fields.push("updated_at = ?");
			values.push(now, id);
			await c.env.DB.prepare(`UPDATE feeds SET ${fields.join(", ")} WHERE id = ?`)
				.bind(...values)
				.run();
			await invalidateFeedHealthCountCache(c.env.DB);
		}

		const feed = await c.env.DB.prepare("SELECT * FROM feeds WHERE id = ?").bind(id).first<Feed>();
		if (!feed) return c.json({ error: "订阅源不存在" }, 404);
		const displayFeed = {
			...feed,
			icon_url: await resolveDisplayIconUrl(feed.icon_url, feed.site_url || feed.feed_url, c.env.IMAGE_PROXY_SECRET),
		};
		return c.json({ feed: displayFeed });
	})
	.delete("/feeds/:id", async (c) => {
		const id = c.req.param("id");
		// Promote surviving siblings & identify shared R2 keys BEFORE cascading feed delete
		const repair = await repairClustersBeforeFeedDelete(c.env, id);

		// Collect R2 keys to clean up asynchronously after deleting DB row
		const { results: keys } = await c.env.DB.prepare(
			"SELECT content_r2_key, translation_r2_key, raw_email_r2_key FROM articles WHERE feed_id = ?",
		)
			.bind(id)
			.all<{ content_r2_key: string | null; translation_r2_key: string | null; raw_email_r2_key: string | null }>();

		await c.env.DB.prepare("DELETE FROM feeds WHERE id = ?").bind(id).run();
		await invalidateFeedHealthCountCache(c.env.DB);

		const toDelete = Array.from(
			new Set(
				keys
					.flatMap((k) => [k.content_r2_key, k.translation_r2_key, k.raw_email_r2_key])
					.filter((k): k is string => typeof k === "string" && k.length > 0 && !repair.preservedR2Keys.has(k)),
			),
		);

		if (toDelete.length > 0) {
			c.executionCtx.waitUntil(c.env.BUCKET.delete(toDelete).catch(() => {}));
		}

		return c.json({ ok: true });
	})
	.post("/feeds/:id/refresh", async (c) => {
		const id = c.req.param("id");
		const feed = await c.env.DB.prepare("SELECT * FROM feeds WHERE id = ?").bind(id).first<Feed>();
		if (!feed) return c.json({ error: "订阅源不存在" }, 404);
		const body = await c.req
			.json<{ force?: boolean; overwriteExisting?: boolean; skipFulltext?: boolean }>()
			.catch(() => ({} as { force?: boolean; overwriteExisting?: boolean; skipFulltext?: boolean }));
		const result = await refreshFeed(c.env, feed, {
			force: Boolean(body.force || body.overwriteExisting),
			overwriteExisting: Boolean(body.overwriteExisting),
			skipFulltext: Boolean(body.skipFulltext),
			isManual: true,
		});
		return c.json({ result });
	})
	.post("/feeds/refresh-all", async (c) => {
		const body = await c.req
			.json<{ force?: boolean; feedIds?: string[]; limit?: number }>()
			.catch(() => ({} as { force?: boolean; feedIds?: string[]; limit?: number }));
		const batchLimit = Math.min(12, Math.max(1, Math.round(Number(body.limit) || 10)));

		if (Array.isArray(body.feedIds) && body.feedIds.length > 0) {
			const uniqueIds = Array.from(
				new Set(body.feedIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)),
			).slice(0, 12);
			if (uniqueIds.length === 0) return c.json({ results: [] });

			const placeholders = uniqueIds.map(() => "?").join(", ");
			const { results } = await c.env.DB.prepare(
				`SELECT * FROM feeds WHERE type = 'rss' AND is_paused = 0 AND id IN (${placeholders})`,
			)
				.bind(...uniqueIds)
				.all<Feed>();

			const summary = await refreshFeedsBatch(c.env, results, { isManual: true });
			return c.json({ results: summary });
		}

		if (body.force) {
			const { results } = await c.env.DB.prepare(
				"SELECT * FROM feeds WHERE type = 'rss' AND is_paused = 0 ORDER BY COALESCE(last_fetched_at, 0) ASC LIMIT ?",
			)
				.bind(batchLimit)
				.all<Feed>();
			const summary = await refreshFeedsBatch(c.env, results, { isManual: true });
			return c.json({ results: summary });
		}
		const results = await refreshDueFeeds(c.env, batchLimit);
		return c.json({ results });
	})
	.post("/opml/import", async (c) => {
		const body = await c.req.json<{ xml?: string }>().catch(() => ({ xml: "" }));
		const xml = body.xml?.trim();
		if (!xml) return c.json({ error: "OPML 内容不能为空" }, 400);

		const items = parseOpml(xml);
		if (items.length === 0) {
			return c.json({ error: "未解析到有效的 RSS 订阅项" }, 400);
		}

		const now = Math.floor(Date.now() / 1000);
		const folderCache = new Map<string, string>();
		const existingFolders = await c.env.DB.prepare("SELECT id, name FROM folders").all<{ id: string; name: string }>();
		for (const f of existingFolders.results) {
			folderCache.set(f.name.toLowerCase(), f.id);
		}

		let imported = 0;
		let skipped = 0;

		for (const item of items.slice(0, 250)) {
			if (!isSafeHttpUrl(item.feedUrl)) {
				skipped++;
				continue;
			}

			let folderId: string | null = null;
			if (item.folderName) {
				const key = item.folderName.toLowerCase();
				folderId = folderCache.get(key) ?? null;
				if (!folderId) {
					folderId = crypto.randomUUID();
					await c.env.DB.prepare("INSERT OR IGNORE INTO folders (id, name, sort_order) VALUES (?, ?, 50)")
						.bind(folderId, item.folderName)
						.run();
					folderCache.set(key, folderId);
				}
			}

			const fastNews = isFastNewsFolderName(item.folderName);
			const res = await c.env.DB.prepare(
				`INSERT OR IGNORE INTO feeds (
					id, folder_id, type, title, feed_url, site_url, fulltext_mode, ai_summary_enabled, fetch_interval_min, next_fetch_at, created_at, updated_at
				) VALUES (?, ?, 'rss', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
				.bind(
					crypto.randomUUID(),
					folderId,
					item.title,
					item.feedUrl,
					item.siteUrl,
					fastNews ? "off" : "auto",
					fastNews ? 0 : 1,
					fastNews ? 10 : 30,
					now,
					now,
					now,
				)
				.run();

			if ((res.meta?.changes ?? 0) > 0) imported++;
			else skipped++;
		}

		// Kick off first batch refresh in background
		c.executionCtx.waitUntil(refreshDueFeeds(c.env, 10).catch(() => {}));

		return c.json({ imported, skipped, total: items.length });
	})
	.get("/opml/export", async (c) => {
		const [folders, feeds] = await Promise.all([
			c.env.DB.prepare("SELECT id, name FROM folders ORDER BY sort_order ASC, name ASC").all<{
				id: string;
				name: string;
			}>(),
			c.env.DB.prepare("SELECT folder_id, type, title, feed_url, site_url FROM feeds ORDER BY title ASC").all<{
				folder_id: string | null;
				type: string;
				title: string;
				feed_url: string;
				site_url: string | null;
			}>(),
		]);

		const xml = generateOpml(folders.results, feeds.results);
		return new Response(xml, {
			headers: {
				"Content-Type": "text/xml; charset=utf-8",
				"Content-Disposition": 'attachment; filename="cf-rss-subscriptions.opml"',
			},
		});
	})
	.get("/rules", async (c) => {
		const { results } = await c.env.DB.prepare(
			"SELECT * FROM filter_rules ORDER BY CASE WHEN action = 'boost' THEN 0 ELSE 1 END ASC, created_at DESC",
		).all<FilterRule>();
		return c.json({ rules: results });
	})
	.post("/rules", async (c) => {
		const body = await c.req
			.json<{
				name?: string;
				action?: string;
				scope?: string;
				target_id?: string | null;
				field?: string;
				match_type?: string;
				pattern?: string;
				is_enabled?: boolean;
			}>()
			.catch(() => ({} as Record<string, never>));

		const name = body.name?.trim();
		if (!name) return c.json({ error: "规则名称不能为空" }, 400);
		if (!isValidRuleAction(body.action)) return c.json({ error: "无效的规则动作（需为 mute 或 boost）" }, 400);

		const scope = isValidRuleScope(body.scope) ? body.scope : "global";
		const targetId = scope === "global" ? null : body.target_id?.trim() || null;
		if (scope !== "global" && !targetId) {
			return c.json({ error: "非全局规则必须指定目标分组或订阅源" }, 400);
		}

		const field = isValidRuleField(body.field) ? body.field : "title";
		const matchType = isValidRuleMatchType(body.match_type) ? body.match_type : "keyword";
		const validation = validateRulePattern(matchType, body.pattern || "");
		if (!validation.ok) return c.json({ error: validation.error }, 400);

		const id = crypto.randomUUID();
		const now = Math.floor(Date.now() / 1000);
		await c.env.DB.prepare(
			`INSERT INTO filter_rules (
				id, name, action, scope, target_id, field, match_type, pattern, is_enabled, match_count, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
		)
			.bind(
				id,
				name.slice(0, 80),
				body.action,
				scope,
				targetId,
				field,
				matchType,
				validation.pattern,
				body.is_enabled === false ? 0 : 1,
				now,
				now,
			)
			.run();

		const rule = await c.env.DB.prepare("SELECT * FROM filter_rules WHERE id = ?").bind(id).first<FilterRule>();
		return c.json({ rule }, 201);
	})
	.patch("/rules/:id", async (c) => {
		const id = c.req.param("id");
		const existing = await c.env.DB.prepare("SELECT * FROM filter_rules WHERE id = ?").bind(id).first<FilterRule>();
		if (!existing) return c.json({ error: "规则不存在" }, 404);

		const body = await c.req
			.json<{
				name?: string;
				action?: string;
				scope?: string;
				target_id?: string | null;
				field?: string;
				match_type?: string;
				pattern?: string;
				is_enabled?: boolean;
			}>()
			.catch(() => ({} as Record<string, never>));

		const nextMatchType = isValidRuleMatchType(body.match_type) ? body.match_type : existing.match_type;
		const nextPatternRaw = typeof body.pattern === "string" ? body.pattern : existing.pattern;
		const validation = validateRulePattern(nextMatchType, nextPatternRaw);
		if (!validation.ok) return c.json({ error: validation.error }, 400);

		const nextScope = isValidRuleScope(body.scope) ? body.scope : existing.scope;
		const nextTargetId =
			nextScope === "global"
				? null
				: body.target_id !== undefined
					? body.target_id?.trim() || null
					: existing.target_id;
		if (nextScope !== "global" && !nextTargetId) {
			return c.json({ error: "非全局规则必须指定目标分组或订阅源" }, 400);
		}

		const now = Math.floor(Date.now() / 1000);
		await c.env.DB.prepare(
			`UPDATE filter_rules SET
				name = ?,
				action = ?,
				scope = ?,
				target_id = ?,
				field = ?,
				match_type = ?,
				pattern = ?,
				is_enabled = ?,
				updated_at = ?
			 WHERE id = ?`,
		)
			.bind(
				typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : existing.name,
				isValidRuleAction(body.action) ? body.action : existing.action,
				nextScope,
				nextTargetId,
				isValidRuleField(body.field) ? body.field : existing.field,
				nextMatchType,
				validation.pattern,
				typeof body.is_enabled === "boolean" ? (body.is_enabled ? 1 : 0) : existing.is_enabled,
				now,
				id,
			)
			.run();

		const rule = await c.env.DB.prepare("SELECT * FROM filter_rules WHERE id = ?").bind(id).first<FilterRule>();
		return c.json({ rule });
	})
	.delete("/rules/:id", async (c) => {
		const id = c.req.param("id");
		await c.env.DB.prepare("DELETE FROM filter_rules WHERE id = ?").bind(id).run();
		return c.json({ ok: true });
	})
	.post("/rules/apply", async (c) => {
		const body = await c.req.json<{ days?: number }>().catch(() => ({} as { days?: number }));
		const result = await applyFilterRulesToRecentArticles(c.env, body.days ?? 7);
		return c.json({ result });
	});
