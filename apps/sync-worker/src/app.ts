import type {
	CloudEmailInboxAckRequest,
	CloudEmailInboxAckResponse,
	CloudEmailInboxItem,
	CloudEmailInboxListResponse,
	FeedType,
	FulltextMode,
	SyncArticleStateRecord,
	SyncFeedRecord,
	SyncFolderRecord,
	SyncPullResponse,
	SyncPushRequest,
	SyncPushResponse,
} from "@rssctl/shared";
import { Hono } from "hono";
import { type SyncWorkerEnv, requireSyncToken } from "./auth.js";

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.byteLength; i += chunkSize) {
		const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

async function getCurrentCursor(db: D1Database): Promise<number> {
	const row = await db.prepare("SELECT value FROM sync_meta WHERE key = 'cursor'").first<{ value: string }>();
	return Number(row?.value || "0") || 0;
}

export function createSyncApp(): Hono<{ Bindings: SyncWorkerEnv }> {
	const app = new Hono<{ Bindings: SyncWorkerEnv }>();

	app.get("/health", (c) => c.json({ ok: true, service: "rssctl-sync", version: "0.1.0" }));

	app.use("/api/*", requireSyncToken);

	app.get("/api/sync/pull", async (c) => {
		const since = Math.max(0, Number.parseInt(c.req.query("since") || "0", 10) || 0);
		const [cursor, foldersRes, feedsRes, statesRes] = await Promise.all([
			getCurrentCursor(c.env.DB),
			c.env.DB.prepare(
				"SELECT id, name, sort_order, updated_at, deleted_at FROM sync_folders WHERE rev > ? ORDER BY rev ASC",
			)
				.bind(since)
				.all<Record<string, unknown>>(),
			c.env.DB.prepare(
				`SELECT id, folder_id, type, title, feed_url, site_url, description, icon_url,
						fulltext_mode, fetch_interval_min, updated_at, deleted_at
				 FROM sync_feeds WHERE rev > ? ORDER BY rev ASC`,
			)
				.bind(since)
				.all<Record<string, unknown>>(),
			c.env.DB.prepare(
				`SELECT article_key, feed_url, article_url, title, is_read, is_starred, is_archived, updated_at
				 FROM sync_article_states WHERE rev > ? ORDER BY rev ASC`,
			)
				.bind(since)
				.all<Record<string, unknown>>(),
		]);

		const folders: SyncFolderRecord[] = (foldersRes.results || []).map((r) => ({
			id: String(r.id),
			name: String(r.name),
			sortOrder: Number(r.sort_order ?? 0),
			updatedAt: Number(r.updated_at),
			deletedAt: r.deleted_at == null ? null : Number(r.deleted_at),
		}));

		const feeds: SyncFeedRecord[] = (feedsRes.results || []).map((r) => ({
			id: String(r.id),
			folderId: r.folder_id == null ? null : String(r.folder_id),
			type: (r.type === "newsletter" ? "newsletter" : "rss") as FeedType,
			title: String(r.title),
			feedUrl: String(r.feed_url),
			siteUrl: r.site_url == null ? null : String(r.site_url),
			description: r.description == null ? null : String(r.description),
			iconUrl: r.icon_url == null ? null : String(r.icon_url),
			fulltextMode: (r.fulltext_mode || "auto") as FulltextMode,
			fetchIntervalMin: Number(r.fetch_interval_min ?? 30),
			updatedAt: Number(r.updated_at),
			deletedAt: r.deleted_at == null ? null : Number(r.deleted_at),
		}));

		const states: SyncArticleStateRecord[] = (statesRes.results || []).map((r) => ({
			articleKey: String(r.article_key),
			feedUrl: r.feed_url == null ? null : String(r.feed_url),
			articleUrl: r.article_url == null ? null : String(r.article_url),
			title: r.title == null ? null : String(r.title),
			isRead: Number(r.is_read) === 1,
			isStarred: Number(r.is_starred) === 1,
			isArchived: Number(r.is_archived) === 1,
			updatedAt: Number(r.updated_at),
		}));

		const response: SyncPullResponse = { cursor, folders, feeds, states };
		return c.json(response);
	});

	app.post("/api/sync/push", async (c) => {
		const body = (await c.req.json()) as SyncPushRequest;
		const folders = Array.isArray(body.folders) ? body.folders : [];
		const feeds = Array.isArray(body.feeds) ? body.feeds : [];
		const states = Array.isArray(body.states) ? body.states : [];

		const currentCursor = await getCurrentCursor(c.env.DB);
		const totalItems = folders.length + feeds.length + states.length;
		if (totalItems === 0) {
			const res: SyncPushResponse = { cursor: currentCursor, applied: { folders: 0, feeds: 0, states: 0 } };
			return c.json(res);
		}

		const nextRev = currentCursor + 1;
		const stmts: D1PreparedStatement[] = [];

		for (const f of folders) {
			stmts.push(
				c.env.DB.prepare(
					`INSERT INTO sync_folders (id, name, sort_order, updated_at, deleted_at, rev)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						 name = excluded.name,
						 sort_order = excluded.sort_order,
						 updated_at = excluded.updated_at,
						 deleted_at = excluded.deleted_at,
						 rev = excluded.rev
					 WHERE excluded.updated_at >= sync_folders.updated_at`,
				).bind(f.id, f.name, f.sortOrder ?? 0, f.updatedAt, f.deletedAt ?? null, nextRev),
			);
		}

		for (const f of feeds) {
			stmts.push(
				c.env.DB.prepare(
					`INSERT INTO sync_feeds (
						id, folder_id, type, title, feed_url, site_url, description, icon_url,
						fulltext_mode, fetch_interval_min, updated_at, deleted_at, rev
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(feed_url) DO UPDATE SET
						folder_id = excluded.folder_id,
						type = excluded.type,
						title = excluded.title,
						site_url = excluded.site_url,
						description = excluded.description,
						icon_url = excluded.icon_url,
						fulltext_mode = excluded.fulltext_mode,
						fetch_interval_min = excluded.fetch_interval_min,
						updated_at = excluded.updated_at,
						deleted_at = excluded.deleted_at,
						rev = excluded.rev
					WHERE excluded.updated_at >= sync_feeds.updated_at`,
				).bind(
					f.id,
					f.folderId ?? null,
					f.type || "rss",
					f.title,
					f.feedUrl,
					f.siteUrl ?? null,
					f.description ?? null,
					f.iconUrl ?? null,
					f.fulltextMode || "auto",
					f.fetchIntervalMin ?? 30,
					f.updatedAt,
					f.deletedAt ?? null,
					nextRev,
				),
			);
		}

		for (const s of states) {
			stmts.push(
				c.env.DB.prepare(
					`INSERT INTO sync_article_states (
						article_key, feed_url, article_url, title, is_read, is_starred, is_archived, updated_at, rev
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(article_key) DO UPDATE SET
						feed_url = COALESCE(excluded.feed_url, sync_article_states.feed_url),
						article_url = COALESCE(excluded.article_url, sync_article_states.article_url),
						title = COALESCE(excluded.title, sync_article_states.title),
						is_read = excluded.is_read,
						is_starred = excluded.is_starred,
						is_archived = excluded.is_archived,
						updated_at = excluded.updated_at,
						rev = excluded.rev
					WHERE excluded.updated_at >= sync_article_states.updated_at`,
				).bind(
					s.articleKey,
					s.feedUrl ?? null,
					s.articleUrl ?? null,
					s.title ?? null,
					s.isRead ? 1 : 0,
					s.isStarred ? 1 : 0,
					s.isArchived ? 1 : 0,
					s.updatedAt,
					nextRev,
				),
			);
		}

		stmts.push(
			c.env.DB.prepare(
				"INSERT INTO sync_meta (key, value) VALUES ('cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			).bind(String(nextRev)),
		);

		// D1 batch executes atomically and counts as a single Worker query
		await c.env.DB.batch(stmts);

		const response: SyncPushResponse = {
			cursor: nextRev,
			applied: {
				folders: folders.length,
				feeds: feeds.length,
				states: states.length,
			},
		};
		return c.json(response);
	});

	app.get("/api/inbox", async (c) => {
		const limit = Math.max(1, Math.min(100, Number.parseInt(c.req.query("limit") || "50", 10) || 50));
		const res = await c.env.DB.prepare(
			"SELECT id, envelope_from, envelope_to, subject, received_at, r2_key, raw_email_b64 FROM sync_email_inbox ORDER BY received_at ASC LIMIT ?",
		)
			.bind(limit)
			.all<Record<string, unknown>>();

		const items: CloudEmailInboxItem[] = [];
		for (const row of res.results || []) {
			let rawEmailBase64 = typeof row.raw_email_b64 === "string" ? row.raw_email_b64 : "";
			if (!rawEmailBase64 && typeof row.r2_key === "string" && c.env.BUCKET) {
				const obj = await c.env.BUCKET.get(row.r2_key);
				if (obj) {
					rawEmailBase64 = bytesToBase64(new Uint8Array(await obj.arrayBuffer()));
				}
			}
			if (!rawEmailBase64) continue;
			items.push({
				id: String(row.id),
				envelopeFrom: String(row.envelope_from),
				envelopeTo: String(row.envelope_to),
				subject: row.subject == null ? null : String(row.subject),
				receivedAt: Number(row.received_at),
				rawEmailBase64,
			});
		}

		const response: CloudEmailInboxListResponse = { items };
		return c.json(response);
	});

	app.post("/api/inbox/ack", async (c) => {
		const body = (await c.req.json()) as CloudEmailInboxAckRequest;
		const ids = Array.isArray(body.ids) ? body.ids.map((v) => String(v).trim()).filter(Boolean) : [];
		if (ids.length === 0) {
			return c.json<CloudEmailInboxAckResponse>({ acked: 0 });
		}

		const placeholders = ids.map(() => "?").join(", ");
		const existing = await c.env.DB.prepare(
			`SELECT id, r2_key FROM sync_email_inbox WHERE id IN (${placeholders})`,
		)
			.bind(...ids)
			.all<{ id: string; r2_key: string | null }>();

		const r2Keys = (existing.results || []).map((r) => r.r2_key).filter((k): k is string => Boolean(k));
		if (r2Keys.length > 0 && c.env.BUCKET) {
			await c.env.BUCKET.delete(r2Keys);
		}

		await c.env.DB.prepare(`DELETE FROM sync_email_inbox WHERE id IN (${placeholders})`)
			.bind(...ids)
			.run();

		return c.json<CloudEmailInboxAckResponse>({ acked: existing.results?.length ?? 0 });
	});

	return app;
}
