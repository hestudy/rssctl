import { Hono } from "hono";
import type { Feed, Folder, FulltextMode } from "../../shared/types";
import { isSafeHttpUrl } from "../services/crypto";
import {
	clampFetchIntervalMin,
	generateOpml,
	parseOpml,
	refreshDueFeeds,
	refreshFeed,
} from "../services/rss-fetcher";
import { getAppSettings } from "../services/settings";

const FAST_NEWS_FOLDER_PATTERN = /(时讯|快讯|论坛|热点|社交|推特|bluesky|breaking|newsflash|forum|social)/i;

export function isFastNewsFolderName(folderName: string | null | undefined): boolean {
	if (!folderName) return false;
	return FAST_NEWS_FOLDER_PATTERN.test(folderName);
}

export const feedsRoutes = new Hono<{ Bindings: Env }>()
	.get("/folders", async (c) => {
		const { results } = await c.env.DB.prepare(
			`SELECT fo.*,
				COALESCE((
					SELECT COUNT(*) FROM articles a
					JOIN feeds f ON f.id = a.feed_id
					WHERE f.folder_id = fo.id AND a.is_read = 0
				), 0) AS unread_count
			 FROM folders fo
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
				fulltext_mode?: FulltextMode;
				ai_summary_enabled?: boolean;
				auto_translate?: boolean;
				fetch_interval_min?: number;
			}>()
			.catch(() => ({} as Record<string, never>));

		const folder = await c.env.DB.prepare("SELECT id, name FROM folders WHERE id = ?")
			.bind(id)
			.first<{ id: string; name: string }>();
		if (!folder) return c.json({ error: "文件夹不存在" }, 404);

		const now = Math.floor(Date.now() / 1000);
		const fields: string[] = [];
		const values: unknown[] = [];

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

		return c.json({ ok: true, updatedFeeds: res.meta?.changes ?? 0 });
	})
	.delete("/folders/:id", async (c) => {
		const id = c.req.param("id");
		await c.env.DB.prepare("DELETE FROM folders WHERE id = ?").bind(id).run();
		return c.json({ ok: true });
	})
	.get("/feeds", async (c) => {
		const { results } = await c.env.DB.prepare(
			`SELECT f.*,
				COALESCE((SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id AND a.is_read = 0), 0) AS unread_count
			 FROM feeds f
			 ORDER BY f.type ASC, f.title COLLATE NOCASE ASC`,
		).all<Feed>();

		const stats = await c.env.DB.prepare(
			`SELECT
				COUNT(*) AS total,
				SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread,
				SUM(CASE WHEN is_starred = 1 THEN 1 ELSE 0 END) AS starred,
				SUM(CASE WHEN ai_score >= 4 AND is_read = 0 THEN 1 ELSE 0 END) AS high_score_unread,
				COALESCE(MAX(fetched_at), 0) AS latest_fetched_at
			 FROM articles`,
		).first<{
			total: number;
			unread: number;
			starred: number;
			high_score_unread: number;
			latest_fetched_at: number;
		}>();

		const newsletterUnread = await c.env.DB.prepare(
			`SELECT COUNT(*) AS cnt FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE f.type = 'newsletter' AND a.is_read = 0`,
		).first<{ cnt: number }>();

		return c.json({
			feeds: results,
			counts: {
				total: stats?.total ?? 0,
				unread: stats?.unread ?? 0,
				starred: stats?.starred ?? 0,
				high_score_unread: stats?.high_score_unread ?? 0,
				newsletter_unread: newsletterUnread?.cnt ?? 0,
				latest_fetched_at: stats?.latest_fetched_at ?? 0,
			},
		});
	})
	.post("/feeds", async (c) => {
		const body = await c.req
			.json<{
				feed_url?: string;
				title?: string;
				folder_id?: string | null;
				fulltext_mode?: FulltextMode;
				ai_summary_enabled?: boolean;
				auto_translate?: boolean;
				fetch_interval_min?: number;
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

		await c.env.DB.prepare(
			`INSERT INTO feeds (
				id, folder_id, type, title, feed_url, fulltext_mode,
				ai_summary_enabled, auto_translate, fetch_interval_min, next_fetch_at, created_at, updated_at
			) VALUES (?, ?, 'rss', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(
				id,
				body.folder_id || null,
				body.title?.trim() || feedUrl,
				feedUrl,
				fulltextMode,
				body.ai_summary_enabled === false ? 0 : 1,
				body.auto_translate ? 1 : 0,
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

		return c.json({ feed: updated, refresh: refreshResult }, 201);
	})
	.patch("/feeds/:id", async (c) => {
		const id = c.req.param("id");
		const body = await c.req
			.json<{
				title?: string;
				folder_id?: string | null;
				fulltext_mode?: FulltextMode;
				ai_summary_enabled?: boolean;
				auto_translate?: boolean;
				is_paused?: boolean;
				fetch_interval_min?: number;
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
		}

		const feed = await c.env.DB.prepare("SELECT * FROM feeds WHERE id = ?").bind(id).first<Feed>();
		if (!feed) return c.json({ error: "订阅源不存在" }, 404);
		return c.json({ feed });
	})
	.delete("/feeds/:id", async (c) => {
		const id = c.req.param("id");
		// Collect R2 keys to clean up asynchronously after deleting DB row
		const { results: keys } = await c.env.DB.prepare(
			"SELECT content_r2_key, translation_r2_key, raw_email_r2_key FROM articles WHERE feed_id = ?",
		)
			.bind(id)
			.all<{ content_r2_key: string | null; translation_r2_key: string | null; raw_email_r2_key: string | null }>();

		await c.env.DB.prepare("DELETE FROM feeds WHERE id = ?").bind(id).run();

		const toDelete = keys
			.flatMap((k) => [k.content_r2_key, k.translation_r2_key, k.raw_email_r2_key])
			.filter((k): k is string => Boolean(k));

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

			const settled = await Promise.allSettled(results.map((f) => refreshFeed(c.env, f, { isManual: true })));
			const summary = settled.map((s, idx) =>
				s.status === "fulfilled"
					? s.value
					: { feedId: results[idx].id, status: "error" as const, insertedCount: 0, error: String(s.reason) },
			);
			return c.json({ results: summary });
		}

		if (body.force) {
			const { results } = await c.env.DB.prepare(
				"SELECT * FROM feeds WHERE type = 'rss' AND is_paused = 0 ORDER BY COALESCE(last_fetched_at, 0) ASC LIMIT ?",
			)
				.bind(batchLimit)
				.all<Feed>();
			const settled = await Promise.allSettled(results.map((f) => refreshFeed(c.env, f, { isManual: true })));
			const summary = settled.map((s, idx) =>
				s.status === "fulfilled"
					? s.value
					: { feedId: results[idx].id, status: "error" as const, insertedCount: 0, error: String(s.reason) },
			);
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
	});
