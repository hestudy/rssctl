import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
	type Article,
	type ArticleCompact,
	type Digest,
	type Feed,
	type FeedType,
	type FeedWithStats,
	type FetchFeedSummary,
	type Folder,
	type FulltextMode,
	type FulltextStatus,
	type SyncArticleStateRecord,
	type SyncFeedRecord,
	type SyncFolderRecord,
	type SyncRunSummary,
	computeArticleKey,
	generateOpml,
	normalizeTrackingUrl,
	parseOpml,
} from "@rssctl/shared";
import { type ResolvedConfig, resolveConfig, saveConfigFile } from "./config.js";
import { getMeta, openDatabase, setMeta } from "./db.js";
import { decodeFeedResponse, parseFeedText } from "./feed-parser.js";
import { fetchFulltext, shouldAttemptFulltext } from "./fulltext.js";
import { budgetMarkdownLength, countEffectiveWords, createExcerpt, htmlToMarkdown } from "./markdown.js";
import { parseNewsletterRawEmail } from "./newsletter.js";
import { CloudSyncClient } from "./sync-client.js";

function nowSec(): number {
	return Math.floor(Date.now() / 1000);
}

function parseTagsJson(raw: unknown): string[] {
	if (typeof raw !== "string" || !raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.map((v) => String(v).trim()).filter(Boolean);
	} catch {
		return [];
	}
}

function parseStringArrayJson(raw: unknown): string[] {
	return parseTagsJson(raw);
}

function sanitizeFtsQuery(raw: string): string {
	const cleaned = raw
		.replace(/["'()*^:]/g, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	if (cleaned.length === 0) return "";
	return cleaned.map((term) => `"${term.replace(/"/g, "")}"`).join(" AND ");
}

function normalizeTitleForDedup(title: string): string {
	return title
		.replace(/^(?:\[[^\]]{1,24}\]|【[^】]{1,24}】)\s*/g, "")
		.toLowerCase()
		.replace(/[\s\p{P}\p{S}]+/gu, "")
		.trim();
}

async function runWithConcurrency<T, R>(
	items: T[],
	concurrency: number,
	worker: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIdx = 0;
	const limit = Math.max(1, Math.min(concurrency, items.length || 1));

	await Promise.all(
		Array.from({ length: limit }, async () => {
			while (true) {
				const idx = nextIdx++;
				if (idx >= items.length) break;
				results[idx] = await worker(items[idx]);
			}
		}),
	);
	return results;
}

export interface RssServiceOptions {
	config?: Partial<ResolvedConfig>;
	dbPath?: string;
	configPath?: string;
	syncUrl?: string;
	syncToken?: string;
	fetchImpl?: typeof fetch;
}

export interface ListArticlesQuery {
	unread?: boolean;
	starred?: boolean;
	archived?: boolean;
	annotated?: boolean;
	unannotated?: boolean;
	feedId?: string;
	folder?: string;
	tag?: string;
	minScore?: number;
	minWords?: number;
	excludeFeeds?: string[];
	dedup?: boolean;
	since?: number;
	limit?: number;
	offset?: number;
	sort?: "latest" | "score";
}

export interface AnnotateArticleInput {
	tldr?: string;
	summary?: string;
	score?: number;
	tags?: string[];
	titleZh?: string;
	notes?: string;
	annotatedBy?: string;
}

export interface SaveDigestInput {
	id?: string;
	title: string;
	editionDate?: string;
	kind?: string;
	contentMd: string;
	articleIds?: string[];
	createdBy?: string;
}

export class RssService {
	readonly config: ResolvedConfig;
	readonly db: DatabaseSync;
	private readonly fetchFn: typeof fetch;

	constructor(options: RssServiceOptions = {}) {
		const base = resolveConfig({
			configPath: options.configPath,
			dbPath: options.dbPath,
			syncUrl: options.syncUrl,
			syncToken: options.syncToken,
		});
		this.config = { ...base, ...(options.config || {}) };
		this.db = openDatabase(this.config.dbPath);
		this.fetchFn = options.fetchImpl ?? fetch;
	}

	close(): void {
		this.db.close();
	}

	getStats(): {
		dbPath: string;
		syncConfigured: boolean;
		syncUrl: string | null;
		lastSyncCursor: number;
		lastSyncAt: number | null;
		folders: number;
		feeds: number;
		articlesTotal: number;
		unread: number;
		starred: number;
		annotated: number;
		digests: number;
	} {
		const folders = (
			this.db.prepare("SELECT COUNT(*) as c FROM folders WHERE deleted_at IS NULL").get() as { c: number }
		).c;
		const feeds = (
			this.db.prepare("SELECT COUNT(*) as c FROM feeds WHERE deleted_at IS NULL").get() as { c: number }
		).c;
		const articlesTotal = (this.db.prepare("SELECT COUNT(*) as c FROM articles").get() as { c: number }).c;
		const unread = (
			this.db
				.prepare("SELECT COUNT(*) as c FROM articles WHERE is_read = 0 AND is_archived = 0")
				.get() as { c: number }
		).c;
		const starred = (
			this.db.prepare("SELECT COUNT(*) as c FROM articles WHERE is_starred = 1").get() as { c: number }
		).c;
		const annotated = (
			this.db.prepare("SELECT COUNT(*) as c FROM articles WHERE annotated_at IS NOT NULL").get() as { c: number }
		).c;
		const digests = (this.db.prepare("SELECT COUNT(*) as c FROM digests").get() as { c: number }).c;
		const lastSyncCursor = Number(getMeta(this.db, "sync_cursor") || "0") || 0;
		const lastSyncAtRaw = getMeta(this.db, "last_sync_at");

		return {
			dbPath: this.config.dbPath,
			syncConfigured: Boolean(this.config.syncUrl && this.config.syncToken),
			syncUrl: this.config.syncUrl,
			lastSyncCursor,
			lastSyncAt: lastSyncAtRaw ? Number(lastSyncAtRaw) : null,
			folders,
			feeds,
			articlesTotal,
			unread,
			starred,
			annotated,
			digests,
		};
	}

	// ---------------- Folders ----------------

	listFolders(): Folder[] {
		const rows = this.db
			.prepare(
				"SELECT id, name, sort_order, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL ORDER BY sort_order ASC, name ASC",
			)
			.all() as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			id: String(r.id),
			name: String(r.name),
			sortOrder: Number(r.sort_order ?? 0),
			createdAt: Number(r.created_at),
			updatedAt: Number(r.updated_at),
			deletedAt: r.deleted_at == null ? null : Number(r.deleted_at),
		}));
	}

	ensureFolder(name: string): Folder {
		const trimmed = name.trim();
		if (!trimmed) throw new Error("Folder name cannot be empty");
		const existing = this.db
			.prepare("SELECT id, name, sort_order, created_at, updated_at, deleted_at FROM folders WHERE name = ?")
			.get(trimmed) as Record<string, unknown> | undefined;
		const now = nowSec();
		if (existing) {
			if (existing.deleted_at != null) {
				this.db
					.prepare("UPDATE folders SET deleted_at = NULL, updated_at = ?, dirty = 1 WHERE id = ?")
					.run(now, String(existing.id));
			}
			return {
				id: String(existing.id),
				name: String(existing.name),
				sortOrder: Number(existing.sort_order ?? 0),
				createdAt: Number(existing.created_at),
				updatedAt: existing.deleted_at != null ? now : Number(existing.updated_at),
				deletedAt: null,
			};
		}

		const id = randomUUID();
		this.db
			.prepare(
				"INSERT INTO folders (id, name, sort_order, created_at, updated_at, deleted_at, dirty) VALUES (?, ?, 0, ?, ?, NULL, 1)",
			)
			.run(id, trimmed, now, now);
		return { id, name: trimmed, sortOrder: 0, createdAt: now, updatedAt: now, deletedAt: null };
	}

	// ---------------- Feeds ----------------

	private mapFeedRow(r: Record<string, unknown>): FeedWithStats {
		return {
			id: String(r.id),
			folderId: r.folder_id == null ? null : String(r.folder_id),
			folderName: r.folder_name == null ? null : String(r.folder_name),
			type: (r.type === "newsletter" ? "newsletter" : "rss") as FeedType,
			title: String(r.title),
			feedUrl: String(r.feed_url),
			siteUrl: r.site_url == null ? null : String(r.site_url),
			description: r.description == null ? null : String(r.description),
			iconUrl: r.icon_url == null ? null : String(r.icon_url),
			fulltextMode: (r.fulltext_mode || "auto") as FulltextMode,
			fetchIntervalMin: Number(r.fetch_interval_min ?? 30),
			etag: r.etag == null ? null : String(r.etag),
			lastModified: r.last_modified == null ? null : String(r.last_modified),
			lastFetchedAt: r.last_fetched_at == null ? null : Number(r.last_fetched_at),
			nextFetchAt: r.next_fetch_at == null ? null : Number(r.next_fetch_at),
			errorCount: Number(r.error_count ?? 0),
			lastError: r.last_error == null ? null : String(r.last_error),
			createdAt: Number(r.created_at),
			updatedAt: Number(r.updated_at),
			deletedAt: r.deleted_at == null ? null : Number(r.deleted_at),
			unreadCount: Number(r.unread_count ?? 0),
			totalCount: Number(r.total_count ?? 0),
		};
	}

	listFeeds(options: { folder?: string; includeDeleted?: boolean } = {}): FeedWithStats[] {
		const conditions: string[] = [];
		const params: Array<string | number> = [];
		if (!options.includeDeleted) {
			conditions.push("f.deleted_at IS NULL");
		}
		if (options.folder) {
			conditions.push("LOWER(fo.name) = LOWER(?)");
			params.push(options.folder.trim());
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const rows = this.db
			.prepare(
				`SELECT
					f.*,
					fo.name AS folder_name,
					COALESCE(SUM(CASE WHEN a.id IS NOT NULL AND a.is_read = 0 AND a.is_archived = 0 THEN 1 ELSE 0 END), 0) AS unread_count,
					COUNT(a.id) AS total_count
				FROM feeds f
				LEFT JOIN folders fo ON fo.id = f.folder_id AND fo.deleted_at IS NULL
				LEFT JOIN articles a ON a.feed_id = f.id
				${where}
				GROUP BY f.id
				ORDER BY COALESCE(fo.name, 'zzzz'), f.title ASC`,
			)
			.all(...params) as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapFeedRow(r));
	}

	getFeed(idOrUrl: string): FeedWithStats | null {
		const key = idOrUrl.trim();
		const row = this.db
			.prepare(
				`SELECT
					f.*,
					fo.name AS folder_name,
					COALESCE(SUM(CASE WHEN a.id IS NOT NULL AND a.is_read = 0 AND a.is_archived = 0 THEN 1 ELSE 0 END), 0) AS unread_count,
					COUNT(a.id) AS total_count
				FROM feeds f
				LEFT JOIN folders fo ON fo.id = f.folder_id AND fo.deleted_at IS NULL
				LEFT JOIN articles a ON a.feed_id = f.id
				WHERE (f.id = ? OR f.feed_url = ?) AND f.deleted_at IS NULL
				GROUP BY f.id`,
			)
			.get(key, key) as Record<string, unknown> | undefined;
		return row ? this.mapFeedRow(row) : null;
	}

	async addFeed(input: {
		url: string;
		title?: string;
		folder?: string;
		fulltextMode?: FulltextMode;
		fetchNow?: boolean;
	}): Promise<{ feed: FeedWithStats; fetchResult?: FetchFeedSummary }> {
		const feedUrl = input.url.trim();
		if (!feedUrl) throw new Error("Feed URL is required");

		const folderId = input.folder ? this.ensureFolder(input.folder).id : null;
		const now = nowSec();
		const existing = this.db
			.prepare("SELECT id, deleted_at FROM feeds WHERE feed_url = ?")
			.get(feedUrl) as { id: string; deleted_at: number | null } | undefined;

		let feedId: string;
		if (existing) {
			feedId = existing.id;
			this.db
				.prepare(
					`UPDATE feeds
					 SET deleted_at = NULL,
						 folder_id = COALESCE(?, folder_id),
						 title = COALESCE(?, title),
						 fulltext_mode = COALESCE(?, fulltext_mode),
						 updated_at = ?,
						 dirty = 1
					 WHERE id = ?`,
				)
				.run(folderId, input.title?.trim() || null, input.fulltextMode || null, now, feedId);
		} else {
			feedId = randomUUID();
			const defaultTitle = input.title?.trim() || feedUrl;
			this.db
				.prepare(
					`INSERT INTO feeds (
						id, folder_id, type, title, feed_url, site_url, description, icon_url,
						fulltext_mode, fetch_interval_min, created_at, updated_at, deleted_at, dirty
					) VALUES (?, ?, 'rss', ?, ?, NULL, NULL, NULL, ?, 30, ?, ?, NULL, 1)`,
				)
				.run(feedId, folderId, defaultTitle, feedUrl, input.fulltextMode || this.config.defaultFulltextMode, now, now);
		}

		let fetchResult: FetchFeedSummary | undefined;
		if (input.fetchNow) {
			fetchResult = await this.fetchFeed(feedId, { force: true });
		}

		const feed = this.getFeed(feedId);
		if (!feed) throw new Error("Failed to load created feed");
		return { feed, fetchResult };
	}

	removeFeed(idOrUrl: string): { removed: boolean; feedId?: string } {
		const existing = this.getFeed(idOrUrl);
		if (!existing) return { removed: false };
		const now = nowSec();
		this.db
			.prepare("UPDATE feeds SET deleted_at = ?, updated_at = ?, dirty = 1 WHERE id = ?")
			.run(now, now, existing.id);
		return { removed: true, feedId: existing.id };
	}

	importOpml(opmlXml: string): { imported: number; skipped: number; foldersCreated: number } {
		const items = parseOpml(opmlXml);
		const existingFolders = new Set(this.listFolders().map((f) => f.name.toLowerCase()));
		let foldersCreated = 0;
		let imported = 0;
		let skipped = 0;
		const now = nowSec();

		this.db.exec("BEGIN");
		try {
			for (const item of items) {
				let folderId: string | null = null;
				if (item.folderName) {
					const key = item.folderName.trim().toLowerCase();
					const folder = this.ensureFolder(item.folderName);
					folderId = folder.id;
					if (!existingFolders.has(key)) {
						existingFolders.add(key);
						foldersCreated++;
					}
				}
				const existing = this.db
					.prepare("SELECT id, deleted_at FROM feeds WHERE feed_url = ?")
					.get(item.feedUrl) as { id: string; deleted_at: number | null } | undefined;

				if (existing && existing.deleted_at == null) {
					skipped++;
					continue;
				}
				if (existing) {
					this.db
						.prepare(
							"UPDATE feeds SET deleted_at = NULL, folder_id = ?, title = ?, site_url = COALESCE(?, site_url), updated_at = ?, dirty = 1 WHERE id = ?",
						)
						.run(folderId, item.title, item.siteUrl, now, existing.id);
				} else {
					this.db
						.prepare(
							`INSERT INTO feeds (
								id, folder_id, type, title, feed_url, site_url, fulltext_mode,
								fetch_interval_min, created_at, updated_at, deleted_at, dirty
							) VALUES (?, ?, 'rss', ?, ?, ?, ?, 30, ?, ?, NULL, 1)`,
						)
						.run(
							randomUUID(),
							folderId,
							item.title,
							item.feedUrl,
							item.siteUrl,
							this.config.defaultFulltextMode,
							now,
							now,
						);
				}
				imported++;
			}
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
		return { imported, skipped, foldersCreated };
	}

	exportOpml(): string {
		const folders = this.listFolders().map((f) => ({ id: f.id, name: f.name }));
		const feeds = this.listFeeds().map((f) => ({
			folderId: f.folderId,
			type: f.type,
			title: f.title,
			feedUrl: f.feedUrl,
			siteUrl: f.siteUrl,
		}));
		return generateOpml(folders, feeds);
	}

	// ---------------- Fetching ----------------

	private async upsertArticleFromFeed(params: {
		feedId: string;
		feedUrl: string;
		guid: string;
		title: string;
		url: string | null;
		author: string | null;
		publishedAt: number;
		contentHtml: string;
		fulltextMode: FulltextMode;
		fulltextStatus?: FulltextStatus;
		fetchFulltextNow?: boolean;
	}): Promise<"inserted" | "updated" | "unchanged"> {
		const articleKey = await computeArticleKey(params.feedUrl, params.guid, params.url);
		const existing = this.db
			.prepare(
				"SELECT id, title, published_at, fetched_at, content_md, fulltext_status FROM articles WHERE article_key = ? OR (feed_id = ? AND guid = ?)",
			)
			.get(articleKey, params.feedId, params.guid) as
			| {
					id: string;
					title: string;
					published_at: number;
					fetched_at: number;
					content_md: string;
					fulltext_status: string;
			  }
			| undefined;

		const rawHtml = params.contentHtml || "";
		let fulltextStatus: FulltextStatus = params.fulltextStatus ?? "rss";
		let contentMd = htmlToMarkdown(rawHtml);
		let wordCount = countEffectiveWords(contentMd);

		if (
			!existing &&
			params.url &&
			(params.fetchFulltextNow || params.fulltextMode === "always") &&
			shouldAttemptFulltext(rawHtml, params.fulltextMode, Boolean(params.fetchFulltextNow))
		) {
			const extracted = await fetchFulltext(params.url, {
				timeoutMs: this.config.fetchTimeoutMs,
				fetchImpl: this.fetchFn,
			});
			if (extracted && extracted.wordCount > wordCount) {
				contentMd = extracted.markdown;
				wordCount = extracted.wordCount;
				fulltextStatus = "fetched";
			}
		}

		const excerpt = createExcerpt(contentMd || rawHtml);
		const now = nowSec();

		if (existing) {
			const needsDateFix = existing.published_at === existing.fetched_at && params.publishedAt !== existing.published_at;
			const richerContent = existing.fulltext_status === "rss" && contentMd.length > existing.content_md.length + 100;
			if (existing.title !== params.title || richerContent || needsDateFix) {
				this.db
					.prepare(
						`UPDATE articles
						 SET title = ?,
							 published_at = CASE WHEN ? THEN ? ELSE published_at END,
							 content_html = '',
							 content_md = CASE WHEN ? THEN ? ELSE content_md END,
							 excerpt = CASE WHEN ? THEN ? ELSE excerpt END,
							 word_count = CASE WHEN ? THEN ? ELSE word_count END,
							 fulltext_status = CASE WHEN ? THEN ? ELSE fulltext_status END
						 WHERE id = ?`,
					)
					.run(
						params.title,
						needsDateFix ? 1 : 0,
						params.publishedAt,
						richerContent ? 1 : 0,
						contentMd,
						richerContent ? 1 : 0,
						excerpt,
						richerContent ? 1 : 0,
						wordCount,
						richerContent ? 1 : 0,
						fulltextStatus,
						existing.id,
					);
				return "updated";
			}
			return "unchanged";
		}

		// Apply any pending cross-device state synced from Cloudflare before this article arrived locally
		const pending = this.db
			.prepare("SELECT is_read, is_starred, is_archived, updated_at FROM pending_states WHERE article_key = ?")
			.get(articleKey) as
			| { is_read: number; is_starred: number; is_archived: number; updated_at: number }
			| undefined;

		this.db
			.prepare(
				`INSERT INTO articles (
					id, article_key, feed_id, guid, title, url, author, published_at, fetched_at,
					excerpt, content_html, content_md, fulltext_status, word_count,
					is_read, is_starred, is_archived, state_updated_at, state_dirty
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, 0)`,
			)
			.run(
				randomUUID(),
				articleKey,
				params.feedId,
				params.guid,
				params.title,
				params.url,
				params.author,
				params.publishedAt,
				now,
				excerpt,
				contentMd,
				fulltextStatus,
				wordCount,
				pending?.is_read ?? 0,
				pending?.is_starred ?? 0,
				pending?.is_archived ?? 0,
				pending?.updated_at ?? 0,
			);

		if (pending) {
			this.db.prepare("DELETE FROM pending_states WHERE article_key = ?").run(articleKey);
		}
		return "inserted";
	}

	async fetchFeed(
		feedId: string,
		options: { force?: boolean; fulltext?: boolean } = {},
	): Promise<FetchFeedSummary> {
		const feed = this.getFeed(feedId);
		if (!feed) throw new Error(`Feed not found: ${feedId}`);
		if (feed.type !== "rss") {
			return { feedId: feed.id, title: feed.title, status: "skipped", inserted: 0, updated: 0 };
		}

		const now = nowSec();
		if (!options.force && feed.nextFetchAt && feed.nextFetchAt > now) {
			return { feedId: feed.id, title: feed.title, status: "skipped", inserted: 0, updated: 0 };
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.config.fetchTimeoutMs);
		try {
			const headers: Record<string, string> = {
				"User-Agent": "rssctl/0.1 (+https://github.com/hestudy/rssctl)",
				Accept: "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml;q=0.9, */*;q=0.8",
			};
			if (!options.force && feed.etag) headers["If-None-Match"] = feed.etag;
			if (!options.force && feed.lastModified) headers["If-Modified-Since"] = feed.lastModified;

			const res = await this.fetchFn(feed.feedUrl, {
				signal: controller.signal,
				redirect: "follow",
				headers,
			});

			if (res.status === 304) {
				const nextFetchAt = now + feed.fetchIntervalMin * 60;
				this.db
					.prepare("UPDATE feeds SET last_fetched_at = ?, next_fetch_at = ?, error_count = 0, last_error = NULL WHERE id = ?")
					.run(now, nextFetchAt, feed.id);
				return { feedId: feed.id, title: feed.title, status: "not_modified", inserted: 0, updated: 0 };
			}

			if (!res.ok) {
				throw new Error(`HTTP ${res.status} ${res.statusText}`);
			}

			const rawText = decodeFeedResponse(await res.arrayBuffer(), res.headers.get("content-type"));
			const parsed = parseFeedText(rawText, feed.feedUrl);

			// Update feed metadata if feed title was still the raw URL
			const shouldUpdateTitle = feed.title === feed.feedUrl && parsed.title && parsed.title !== feed.feedUrl;
			const nextTitle = shouldUpdateTitle ? parsed.title : feed.title;
			const nextFetchAt = now + feed.fetchIntervalMin * 60;

			this.db
				.prepare(
					`UPDATE feeds
					 SET title = ?,
						 site_url = COALESCE(?, site_url),
						 description = COALESCE(?, description),
						 icon_url = COALESCE(?, icon_url),
						 etag = ?,
						 last_modified = ?,
						 last_fetched_at = ?,
						 next_fetch_at = ?,
						 error_count = 0,
						 last_error = NULL,
						 updated_at = CASE WHEN ? THEN ? ELSE updated_at END,
						 dirty = CASE WHEN ? THEN 1 ELSE dirty END
					 WHERE id = ?`,
				)
				.run(
					nextTitle,
					parsed.siteUrl,
					parsed.description,
					parsed.iconUrl,
					res.headers.get("etag"),
					res.headers.get("last-modified"),
					now,
					nextFetchAt,
					shouldUpdateTitle ? 1 : 0,
					now,
					shouldUpdateTitle ? 1 : 0,
					feed.id,
				);

			let inserted = 0;
			let updated = 0;
			for (const item of parsed.items) {
				const outcome = await this.upsertArticleFromFeed({
					feedId: feed.id,
					feedUrl: feed.feedUrl,
					guid: item.guid,
					title: item.title,
					url: item.url,
					author: item.author,
					publishedAt: item.publishedAt,
					contentHtml: item.contentHtml,
					fulltextMode: options.fulltext ? "always" : feed.fulltextMode,
					fetchFulltextNow: options.fulltext,
				});
				if (outcome === "inserted") inserted++;
				else if (outcome === "updated") updated++;
			}

			return { feedId: feed.id, title: nextTitle, status: "ok", inserted, updated };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const nextErrors = feed.errorCount + 1;
			const backoffMin = Math.min(1440, feed.fetchIntervalMin * Math.pow(2, Math.min(nextErrors, 5)));
			this.db
				.prepare(
					"UPDATE feeds SET error_count = ?, last_error = ?, last_fetched_at = ?, next_fetch_at = ? WHERE id = ?",
				)
				.run(nextErrors, msg, now, now + backoffMin * 60, feed.id);
			return { feedId: feed.id, title: feed.title, status: "error", inserted: 0, updated: 0, error: msg };
		} finally {
			clearTimeout(timer);
		}
	}

	async fetchAllFeeds(
		options: { feedId?: string; folder?: string; force?: boolean; fulltext?: boolean; concurrency?: number } = {},
	): Promise<FetchFeedSummary[]> {
		let targets: FeedWithStats[];
		if (options.feedId) {
			const single = this.getFeed(options.feedId);
			if (!single) throw new Error(`Feed not found: ${options.feedId}`);
			targets = [single];
		} else {
			targets = this.listFeeds({ folder: options.folder }).filter((f) => f.type === "rss");
		}
		const concurrency = options.concurrency ?? this.config.concurrency;
		return runWithConcurrency(targets, concurrency, (feed) =>
			this.fetchFeed(feed.id, { force: options.force, fulltext: options.fulltext }),
		);
	}

	// ---------------- Cloud Sync & Newsletter Inbox ----------------

	private getSyncClient(): CloudSyncClient | null {
		if (!this.config.syncUrl || !this.config.syncToken) return null;
		return new CloudSyncClient({
			baseUrl: this.config.syncUrl,
			token: this.config.syncToken,
			timeoutMs: this.config.fetchTimeoutMs,
			fetchImpl: this.fetchFn,
		});
	}

	private normalizeSyncUrl(raw: string): string {
		const trimmed = raw.trim();
		if (!trimmed) return "";
		const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
		let parsed: URL;
		try {
			parsed = new URL(withScheme);
		} catch {
			throw new Error(`Invalid sync URL: ${raw}`);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`Unsupported sync URL protocol: ${parsed.protocol}`);
		}
		return withScheme.replace(/\/+$/, "");
	}

	updateSyncConfig(input: { syncUrl?: string | null; syncToken?: string | null }): ResolvedConfig {
		const patch: { syncUrl?: string; syncToken?: string } = {};
		let nextSyncUrl = this.config.syncUrl;
		let nextSyncToken = this.config.syncToken;

		if (input.syncUrl !== undefined) {
			const normalized = input.syncUrl ? this.normalizeSyncUrl(input.syncUrl) : "";
			patch.syncUrl = normalized;
			nextSyncUrl = normalized || null;
		}
		if (input.syncToken !== undefined) {
			const trimmed = input.syncToken ? input.syncToken.trim() : "";
			patch.syncToken = trimmed;
			nextSyncToken = trimmed || null;
		}

		if (Object.keys(patch).length > 0) {
			saveConfigFile(patch, this.config.configPath);
			this.config.syncUrl = nextSyncUrl;
			this.config.syncToken = nextSyncToken;
		}

		return { ...this.config };
	}

	async testSyncConnection(input?: {
		syncUrl?: string | null;
		syncToken?: string | null;
	}): Promise<{ ok: boolean; service?: string; cursor?: number; error?: string }> {
		const rawUrl = input?.syncUrl !== undefined ? input.syncUrl : this.config.syncUrl;
		const rawToken = input?.syncToken !== undefined ? input.syncToken : this.config.syncToken;

		let baseUrl: string;
		try {
			baseUrl = rawUrl ? this.normalizeSyncUrl(rawUrl) : "";
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
		const token = rawToken ? rawToken.trim() : "";

		if (!baseUrl) {
			return { ok: false, error: "Sync URL is required" };
		}
		if (!token) {
			return { ok: false, error: "Sync Token is required" };
		}

		const client = new CloudSyncClient({
			baseUrl,
			token,
			timeoutMs: Math.min(this.config.fetchTimeoutMs, 8000),
			fetchImpl: this.fetchFn,
		});

		try {
			const health = await client.health();
			const pull = await client.pull(Number.MAX_SAFE_INTEGER);
			return {
				ok: true,
				service: health.service,
				cursor: pull.cursor,
			};
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	private applyPulledFolders(folders: SyncFolderRecord[]): void {
		for (const remote of folders) {
			const local = this.db
				.prepare("SELECT id, updated_at FROM folders WHERE id = ? OR name = ?")
				.get(remote.id, remote.name) as { id: string; updated_at: number } | undefined;
			if (!local) {
				this.db
					.prepare(
						"INSERT INTO folders (id, name, sort_order, created_at, updated_at, deleted_at, dirty) VALUES (?, ?, ?, ?, ?, ?, 0)",
					)
					.run(remote.id, remote.name, remote.sortOrder, remote.updatedAt, remote.updatedAt, remote.deletedAt);
			} else if (remote.updatedAt >= local.updated_at) {
				this.db
					.prepare(
						"UPDATE folders SET name = ?, sort_order = ?, updated_at = ?, deleted_at = ?, dirty = 0 WHERE id = ?",
					)
					.run(remote.name, remote.sortOrder, remote.updatedAt, remote.deletedAt, local.id);
			}
		}
	}

	private applyPulledFeeds(feeds: SyncFeedRecord[]): void {
		for (const remote of feeds) {
			const local = this.db
				.prepare("SELECT id, updated_at FROM feeds WHERE id = ? OR feed_url = ?")
				.get(remote.id, remote.feedUrl) as { id: string; updated_at: number } | undefined;
			const folderExists =
				remote.folderId &&
				Boolean(this.db.prepare("SELECT 1 FROM folders WHERE id = ?").get(remote.folderId));
			const folderId = folderExists ? remote.folderId : null;

			if (!local) {
				this.db
					.prepare(
						`INSERT INTO feeds (
							id, folder_id, type, title, feed_url, site_url, description, icon_url,
							fulltext_mode, fetch_interval_min, created_at, updated_at, deleted_at, dirty
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
					)
					.run(
						remote.id,
						folderId,
						remote.type,
						remote.title,
						remote.feedUrl,
						remote.siteUrl,
						remote.description,
						remote.iconUrl,
						remote.fulltextMode,
						remote.fetchIntervalMin,
						remote.updatedAt,
						remote.updatedAt,
						remote.deletedAt,
					);
			} else if (remote.updatedAt >= local.updated_at) {
				this.db
					.prepare(
						`UPDATE feeds
						 SET folder_id = ?, type = ?, title = ?, site_url = ?, description = ?, icon_url = ?,
							 fulltext_mode = ?, fetch_interval_min = ?, updated_at = ?, deleted_at = ?, dirty = 0
						 WHERE id = ?`,
					)
					.run(
						folderId,
						remote.type,
						remote.title,
						remote.siteUrl,
						remote.description,
						remote.iconUrl,
						remote.fulltextMode,
						remote.fetchIntervalMin,
						remote.updatedAt,
						remote.deletedAt,
						local.id,
					);
			}
		}
	}

	private applyPulledStates(states: SyncArticleStateRecord[]): void {
		for (const remote of states) {
			const local = this.db
				.prepare("SELECT id, state_updated_at FROM articles WHERE article_key = ?")
				.get(remote.articleKey) as { id: string; state_updated_at: number } | undefined;

			if (local) {
				if (remote.updatedAt >= local.state_updated_at) {
					this.db
						.prepare(
							`UPDATE articles
							 SET is_read = ?, is_starred = ?, is_archived = ?, state_updated_at = ?, state_dirty = 0
							 WHERE id = ?`,
						)
						.run(
							remote.isRead ? 1 : 0,
							remote.isStarred ? 1 : 0,
							remote.isArchived ? 1 : 0,
							remote.updatedAt,
							local.id,
						);
				}
			} else {
				this.db
					.prepare(
						`INSERT INTO pending_states (article_key, feed_url, article_url, title, is_read, is_starred, is_archived, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
						 ON CONFLICT(article_key) DO UPDATE SET
							 is_read = excluded.is_read,
							 is_starred = excluded.is_starred,
							 is_archived = excluded.is_archived,
							 updated_at = excluded.updated_at
						 WHERE excluded.updated_at >= pending_states.updated_at`,
					)
					.run(
						remote.articleKey,
						remote.feedUrl,
						remote.articleUrl,
						remote.title,
						remote.isRead ? 1 : 0,
						remote.isStarred ? 1 : 0,
						remote.isArchived ? 1 : 0,
						remote.updatedAt,
					);
			}
		}
	}

	async syncCloud(options: { pullOnly?: boolean; pushOnly?: boolean; skipInbox?: boolean } = {}): Promise<{
		pull?: { folders: number; feeds: number; states: number; cursor: number };
		push?: { folders: number; feeds: number; states: number; cursor: number };
		newslettersIngested: number;
	}> {
		const client = this.getSyncClient();
		if (!client) {
			throw new Error("Cloud sync is not configured. Run `rssctl config set --sync-url <url> --sync-token <token>`.");
		}

		let cursor = Number(getMeta(this.db, "sync_cursor") || "0") || 0;
		let pullResult: { folders: number; feeds: number; states: number; cursor: number } | undefined;
		let pushResult: { folders: number; feeds: number; states: number; cursor: number } | undefined;
		let newslettersIngested = 0;

		if (!options.pushOnly) {
			const pulled = await client.pull(cursor);
			this.db.exec("BEGIN");
			try {
				this.applyPulledFolders(pulled.folders);
				this.applyPulledFeeds(pulled.feeds);
				this.applyPulledStates(pulled.states);
				cursor = Math.max(cursor, pulled.cursor);
				setMeta(this.db, "sync_cursor", String(cursor));
				this.db.exec("COMMIT");
			} catch (err) {
				this.db.exec("ROLLBACK");
				throw err;
			}
			pullResult = {
				folders: pulled.folders.length,
				feeds: pulled.feeds.length,
				states: pulled.states.length,
				cursor,
			};
		}

		if (!options.pullOnly) {
			const dirtyFolders = this.db
				.prepare("SELECT id, name, sort_order, updated_at, deleted_at FROM folders WHERE dirty = 1")
				.all() as Array<Record<string, unknown>>;
			const dirtyFeeds = this.db
				.prepare(
					`SELECT id, folder_id, type, title, feed_url, site_url, description, icon_url,
							fulltext_mode, fetch_interval_min, updated_at, deleted_at
					 FROM feeds WHERE dirty = 1`,
				)
				.all() as Array<Record<string, unknown>>;
			const dirtyStates = this.db
				.prepare(
					`SELECT a.article_key, f.feed_url, a.url AS article_url, a.title,
							a.is_read, a.is_starred, a.is_archived, a.state_updated_at
					 FROM articles a
					 JOIN feeds f ON f.id = a.feed_id
					 WHERE a.state_dirty = 1`,
				)
				.all() as Array<Record<string, unknown>>;

			const foldersPayload: SyncFolderRecord[] = dirtyFolders.map((r) => ({
				id: String(r.id),
				name: String(r.name),
				sortOrder: Number(r.sort_order ?? 0),
				updatedAt: Number(r.updated_at),
				deletedAt: r.deleted_at == null ? null : Number(r.deleted_at),
			}));
			const feedsPayload: SyncFeedRecord[] = dirtyFeeds.map((r) => ({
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
			const statesPayload: SyncArticleStateRecord[] = dirtyStates.map((r) => ({
				articleKey: String(r.article_key),
				feedUrl: r.feed_url == null ? null : String(r.feed_url),
				articleUrl: r.article_url == null ? null : String(r.article_url),
				title: r.title == null ? null : String(r.title),
				isRead: Number(r.is_read) === 1,
				isStarred: Number(r.is_starred) === 1,
				isArchived: Number(r.is_archived) === 1,
				updatedAt: Number(r.state_updated_at),
			}));

			if (foldersPayload.length > 0 || feedsPayload.length > 0 || statesPayload.length > 0) {
				const pushed = await client.push({
					folders: foldersPayload,
					feeds: feedsPayload,
					states: statesPayload,
				});
				this.db.exec("BEGIN");
				try {
					for (const f of foldersPayload) {
						this.db.prepare("UPDATE folders SET dirty = 0 WHERE id = ? AND updated_at = ?").run(f.id, f.updatedAt);
					}
					for (const f of feedsPayload) {
						this.db.prepare("UPDATE feeds SET dirty = 0 WHERE id = ? AND updated_at = ?").run(f.id, f.updatedAt);
					}
					for (const s of statesPayload) {
						this.db
							.prepare("UPDATE articles SET state_dirty = 0 WHERE article_key = ? AND state_updated_at = ?")
							.run(s.articleKey, s.updatedAt);
					}
					cursor = Math.max(cursor, pushed.cursor);
					setMeta(this.db, "sync_cursor", String(cursor));
					this.db.exec("COMMIT");
				} catch (err) {
					this.db.exec("ROLLBACK");
					throw err;
				}
				pushResult = {
					folders: pushed.applied.folders,
					feeds: pushed.applied.feeds,
					states: pushed.applied.states,
					cursor,
				};
			} else {
				pushResult = { folders: 0, feeds: 0, states: 0, cursor };
			}
		}

		// Pull queued newsletters from CF Email Routing inbox, ingest locally, then ack
		if (!options.pushOnly && !options.skipInbox) {
			const inbox = await client.listEmailInbox(50);
			const ackIds: string[] = [];
			for (const item of inbox.items) {
				try {
					const rawBytes = Buffer.from(item.rawEmailBase64, "base64");
					const parsed = await parseNewsletterRawEmail(rawBytes, {
						id: item.id,
						envelopeFrom: item.envelopeFrom,
						receivedAt: item.receivedAt,
					});
					const feedId = this.ensureNewsletterFeed(parsed.virtualFeedUrl, parsed.senderName);
					const outcome = await this.upsertArticleFromFeed({
						feedId,
						feedUrl: parsed.virtualFeedUrl,
						guid: parsed.guid,
						title: parsed.subject,
						url: null,
						author: parsed.senderName,
						publishedAt: parsed.publishedAt,
						contentHtml: parsed.contentHtml,
						fulltextMode: "off",
						fulltextStatus: "email",
					});
					if (outcome === "inserted") newslettersIngested++;
					ackIds.push(item.id);
				} catch {
					// Leave failed email unacked for inspection
				}
			}
			if (ackIds.length > 0) {
				await client.ackEmailInbox(ackIds);
			}
		}

		setMeta(this.db, "last_sync_at", String(nowSec()));
		return { pull: pullResult, push: pushResult, newslettersIngested };
	}

	private ensureNewsletterFeed(virtualFeedUrl: string, senderName: string): string {
		const existing = this.db
			.prepare("SELECT id FROM feeds WHERE feed_url = ?")
			.get(virtualFeedUrl) as { id: string } | undefined;
		const now = nowSec();
		if (existing) {
			this.db
				.prepare("UPDATE feeds SET deleted_at = NULL, updated_at = ? WHERE id = ?")
				.run(now, existing.id);
			return existing.id;
		}
		const folder = this.ensureFolder("Newsletters");
		const id = randomUUID();
		this.db
			.prepare(
				`INSERT INTO feeds (
					id, folder_id, type, title, feed_url, fulltext_mode, fetch_interval_min,
					created_at, updated_at, deleted_at, dirty
				) VALUES (?, ?, 'newsletter', ?, ?, 'off', 1440, ?, ?, NULL, 1)`,
			)
			.run(id, folder.id, senderName, virtualFeedUrl, now, now);
		return id;
	}

	async sync(
		options: {
			skipCloud?: boolean;
			skipFetch?: boolean;
			force?: boolean;
			fulltext?: boolean;
			feedId?: string;
			folder?: string;
		} = {},
	): Promise<SyncRunSummary> {
		let cloudSynced = false;
		let cloudPull: SyncRunSummary["cloudPull"];
		let cloudPush: SyncRunSummary["cloudPush"];
		let newslettersIngested = 0;

		if (!options.skipCloud && this.config.syncUrl && this.config.syncToken) {
			const res = await this.syncCloud();
			cloudSynced = true;
			cloudPull = res.pull;
			cloudPush = res.push;
			newslettersIngested = res.newslettersIngested;
		}

		let feedsFetched = 0;
		let articlesInserted = 0;
		const feedErrors: SyncRunSummary["feedErrors"] = [];

		if (!options.skipFetch) {
			const summaries = await this.fetchAllFeeds({
				feedId: options.feedId,
				folder: options.folder,
				force: options.force,
				fulltext: options.fulltext,
			});
			for (const s of summaries) {
				if (s.status !== "skipped") feedsFetched++;
				articlesInserted += s.inserted;
				if (s.status === "error") {
					feedErrors.push({ feedId: s.feedId, title: s.title, error: s.error || "Unknown error" });
				}
			}
		}

		return {
			cloudSynced,
			cloudPull,
			cloudPush,
			newslettersIngested,
			feedsFetched,
			articlesInserted,
			feedErrors,
		};
	}

	// ---------------- Articles Query & Read ----------------

	private mapArticleCompact(r: Record<string, unknown>): ArticleCompact {
		return {
			id: String(r.id),
			articleKey: String(r.article_key),
			feedId: String(r.feed_id),
			feedTitle: String(r.feed_title || ""),
			folderName: r.folder_name == null ? null : String(r.folder_name),
			title: String(r.title),
			titleZh: r.title_zh == null ? null : String(r.title_zh),
			url: r.url == null ? null : String(r.url),
			author: r.author == null ? null : String(r.author),
			publishedAt: Number(r.published_at),
			excerpt: String(r.excerpt || ""),
			fulltextStatus: (r.fulltext_status || "rss") as FulltextStatus,
			wordCount: Number(r.word_count ?? 0),
			isRead: Number(r.is_read) === 1,
			isStarred: Number(r.is_starred) === 1,
			isArchived: Number(r.is_archived) === 1,
			score: r.score == null ? null : Number(r.score),
			tags: parseTagsJson(r.tags_json),
			tldr: r.tldr == null ? null : String(r.tldr),
			annotatedAt: r.annotated_at == null ? null : Number(r.annotated_at),
		};
	}

	private mapArticleFull(r: Record<string, unknown>): Article {
		return {
			id: String(r.id),
			articleKey: String(r.article_key),
			feedId: String(r.feed_id),
			feedTitle: String(r.feed_title || ""),
			folderName: r.folder_name == null ? null : String(r.folder_name),
			guid: String(r.guid),
			title: String(r.title),
			url: r.url == null ? null : String(r.url),
			author: r.author == null ? null : String(r.author),
			publishedAt: Number(r.published_at),
			fetchedAt: Number(r.fetched_at),
			excerpt: String(r.excerpt || ""),
			contentHtml: String(r.content_html || ""),
			contentMd: String(r.content_md || ""),
			fulltextStatus: (r.fulltext_status || "rss") as FulltextStatus,
			wordCount: Number(r.word_count ?? 0),
			isRead: Number(r.is_read) === 1,
			isStarred: Number(r.is_starred) === 1,
			isArchived: Number(r.is_archived) === 1,
			stateUpdatedAt: Number(r.state_updated_at ?? 0),
			annotation: {
				tldr: r.tldr == null ? null : String(r.tldr),
				summary: r.summary == null ? null : String(r.summary),
				score: r.score == null ? null : Number(r.score),
				tags: parseTagsJson(r.tags_json),
				titleZh: r.title_zh == null ? null : String(r.title_zh),
				notes: r.notes == null ? null : String(r.notes),
				annotatedBy: r.annotated_by == null ? null : String(r.annotated_by),
				annotatedAt: r.annotated_at == null ? null : Number(r.annotated_at),
			},
		};
	}

	listArticles(query: ListArticlesQuery = {}): ArticleCompact[] {
		const conditions: string[] = ["f.deleted_at IS NULL"];
		const params: Array<string | number> = [];

		if (query.unread === true) conditions.push("a.is_read = 0");
		if (query.unread === false) conditions.push("a.is_read = 1");
		if (query.starred === true) conditions.push("a.is_starred = 1");
		if (query.archived === true) {
			conditions.push("a.is_archived = 1");
		} else if (query.archived === false || query.archived === undefined) {
			// Default hides archived unless explicitly requested
			if (query.archived !== undefined || !query.starred) {
				conditions.push("a.is_archived = 0");
			}
		}
		if (query.annotated === true) conditions.push("a.annotated_at IS NOT NULL");
		if (query.unannotated === true) conditions.push("a.annotated_at IS NULL");
		if (query.feedId) {
			conditions.push("(a.feed_id = ? OR f.feed_url = ?)");
			params.push(query.feedId, query.feedId);
		}
		if (query.folder) {
			conditions.push("LOWER(fo.name) = LOWER(?)");
			params.push(query.folder.trim());
		}
		if (query.tag) {
			conditions.push("LOWER(a.tags_json) LIKE LOWER(?)");
			params.push(`%"${query.tag.trim()}"%`);
		}
		if (typeof query.minScore === "number") {
			conditions.push("a.score >= ?");
			params.push(query.minScore);
		}
		if (typeof query.minWords === "number" && query.minWords > 0) {
			conditions.push("a.word_count >= ?");
			params.push(Math.floor(query.minWords));
		}
		if (Array.isArray(query.excludeFeeds) && query.excludeFeeds.length > 0) {
			for (const rawEx of query.excludeFeeds) {
				const ex = rawEx.trim();
				if (!ex) continue;
				conditions.push("(a.feed_id != ? AND f.feed_url != ? AND LOWER(f.title) NOT LIKE LOWER(?))");
				params.push(ex, ex, `%${ex}%`);
			}
		}
		if (typeof query.since === "number") {
			conditions.push("a.published_at >= ?");
			params.push(query.since);
		}

		const orderBy =
			query.sort === "score"
				? "COALESCE(a.score, -1) DESC, a.published_at DESC"
				: "a.published_at DESC";
		const limit = Math.max(1, Math.min(200, query.limit ?? 30));
		const offset = Math.max(0, query.offset ?? 0);
		const sqlLimit = query.dedup ? Math.min(600, (limit + offset) * 3) : limit;
		const sqlOffset = query.dedup ? 0 : offset;

		const rows = this.db
			.prepare(
				`SELECT
					a.id, a.article_key, a.feed_id, f.title AS feed_title, fo.name AS folder_name,
					a.title, a.title_zh, a.url, a.author, a.published_at, a.excerpt,
					a.fulltext_status, a.word_count, a.is_read, a.is_starred, a.is_archived,
					a.score, a.tags_json, a.tldr, a.annotated_at
				FROM articles a
				JOIN feeds f ON f.id = a.feed_id
				LEFT JOIN folders fo ON fo.id = f.folder_id AND fo.deleted_at IS NULL
				WHERE ${conditions.join(" AND ")}
				ORDER BY ${orderBy}
				LIMIT ? OFFSET ?`,
			)
			.all(...params, sqlLimit, sqlOffset) as Array<Record<string, unknown>>;

		const mapped = rows.map((r) => this.mapArticleCompact(r));
		if (!query.dedup) return mapped;

		const seenUrls = new Set<string>();
		const seenTitles = new Set<string>();
		const unique: ArticleCompact[] = [];
		for (const item of mapped) {
			const normUrl = normalizeTrackingUrl(item.url);
			const normTitle = normalizeTitleForDedup(item.title);
			if (normUrl && seenUrls.has(normUrl)) continue;
			if (normTitle.length >= 8 && seenTitles.has(normTitle)) continue;
			if (normUrl) seenUrls.add(normUrl);
			if (normTitle.length >= 8) seenTitles.add(normTitle);
			unique.push(item);
			if (unique.length >= offset + limit) break;
		}
		return unique.slice(offset, offset + limit);
	}

	async getArticle(
		idOrPrefix: string,
		options: { fetchFulltext?: boolean; forceFulltext?: boolean; maxChars?: number } = {},
	): Promise<Article | null> {
		const trimmed = idOrPrefix.trim();
		const row = this.db
			.prepare(
				`SELECT
					a.*, f.title AS feed_title, fo.name AS folder_name
				FROM articles a
				JOIN feeds f ON f.id = a.feed_id
				LEFT JOIN folders fo ON fo.id = f.folder_id AND fo.deleted_at IS NULL
				WHERE a.id = ? OR a.id LIKE ?
				LIMIT 1`,
			)
			.get(trimmed, `${trimmed}%`) as Record<string, unknown> | undefined;

		if (!row) return null;
		let article = this.mapArticleFull(row);

		if ((options.fetchFulltext || options.forceFulltext) && article.url) {
			const shouldFetch = options.forceFulltext || article.fulltextStatus !== "fetched";
			if (shouldFetch) {
				const extracted = await fetchFulltext(article.url, {
					timeoutMs: this.config.fetchTimeoutMs,
					fetchImpl: this.fetchFn,
				});
				if (extracted && (options.forceFulltext || extracted.wordCount > article.wordCount)) {
					const excerpt = createExcerpt(extracted.markdown);
					this.db
						.prepare(
							`UPDATE articles
							 SET content_html = '', content_md = ?, excerpt = ?, word_count = ?, fulltext_status = 'fetched'
							 WHERE id = ?`,
						)
						.run(extracted.markdown, excerpt, extracted.wordCount, article.id);
					article = {
						...article,
						contentHtml: "",
						contentMd: extracted.markdown,
						excerpt,
						wordCount: extracted.wordCount,
						fulltextStatus: "fetched",
					};
				}
			}
		}

		if (options.maxChars && article.contentMd.length > options.maxChars) {
			article = {
				...article,
				contentMd: budgetMarkdownLength(article.contentMd, options.maxChars),
			};
		}

		return article;
	}

	searchArticles(
		rawQuery: string,
		options: { unread?: boolean; starred?: boolean; feedId?: string; folder?: string; limit?: number } = {},
	): ArticleCompact[] {
		const ftsQuery = sanitizeFtsQuery(rawQuery);
		if (!ftsQuery) return [];

		const conditions: string[] = ["f.deleted_at IS NULL", "articles_fts MATCH ?"];
		const params: Array<string | number> = [ftsQuery];

		if (options.unread === true) conditions.push("a.is_read = 0");
		if (options.starred === true) conditions.push("a.is_starred = 1");
		if (options.feedId) {
			conditions.push("(a.feed_id = ? OR f.feed_url = ?)");
			params.push(options.feedId, options.feedId);
		}
		if (options.folder) {
			conditions.push("LOWER(fo.name) = LOWER(?)");
			params.push(options.folder.trim());
		}

		const limit = Math.max(1, Math.min(100, options.limit ?? 20));
		const rows = this.db
			.prepare(
				`SELECT
					a.id, a.article_key, a.feed_id, f.title AS feed_title, fo.name AS folder_name,
					a.title, a.title_zh, a.url, a.author, a.published_at, a.excerpt,
					a.fulltext_status, a.word_count, a.is_read, a.is_starred, a.is_archived,
					a.score, a.tags_json, a.tldr, a.annotated_at
				FROM articles_fts
				JOIN articles a ON a.rowid = articles_fts.rowid
				JOIN feeds f ON f.id = a.feed_id
				LEFT JOIN folders fo ON fo.id = f.folder_id AND fo.deleted_at IS NULL
				WHERE ${conditions.join(" AND ")}
				ORDER BY bm25(articles_fts), a.published_at DESC
				LIMIT ?`,
			)
			.all(...params, limit) as Array<Record<string, unknown>>;

		return rows.map((r) => this.mapArticleCompact(r));
	}

	// ---------------- State Mutations ----------------

	markArticles(
		ids: string[],
		patch: { isRead?: boolean; isStarred?: boolean; isArchived?: boolean },
	): { updated: number } {
		if (ids.length === 0) return { updated: 0 };
		const setClauses: string[] = [];
		const baseParams: Array<number> = [];

		if (typeof patch.isRead === "boolean") {
			setClauses.push("is_read = ?");
			baseParams.push(patch.isRead ? 1 : 0);
		}
		if (typeof patch.isStarred === "boolean") {
			setClauses.push("is_starred = ?");
			baseParams.push(patch.isStarred ? 1 : 0);
		}
		if (typeof patch.isArchived === "boolean") {
			setClauses.push("is_archived = ?");
			baseParams.push(patch.isArchived ? 1 : 0);
		}
		if (setClauses.length === 0) return { updated: 0 };

		const now = nowSec();
		setClauses.push("state_updated_at = ?", "state_dirty = 1");
		baseParams.push(now);

		let updated = 0;
		const stmt = this.db.prepare(
			`UPDATE articles SET ${setClauses.join(", ")} WHERE id = ? OR id LIKE ?`,
		);
		this.db.exec("BEGIN");
		try {
			for (const rawId of ids) {
				const id = rawId.trim();
				if (!id) continue;
				const info = stmt.run(...baseParams, id, `${id}%`);
				updated += Number(info.changes ?? 0);
			}
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
		return { updated };
	}

	markAllRead(filter: { feedId?: string; folder?: string; before?: number } = {}): { updated: number } {
		const conditions: string[] = ["is_read = 0"];
		const params: Array<string | number> = [];

		if (filter.feedId) {
			conditions.push("feed_id = ?");
			params.push(filter.feedId);
		}
		if (filter.folder) {
			conditions.push(
				"feed_id IN (SELECT f.id FROM feeds f JOIN folders fo ON fo.id = f.folder_id WHERE LOWER(fo.name) = LOWER(?))",
			);
			params.push(filter.folder.trim());
		}
		if (typeof filter.before === "number") {
			conditions.push("published_at <= ?");
			params.push(filter.before);
		}

		const now = nowSec();
		const info = this.db
			.prepare(
				`UPDATE articles SET is_read = 1, state_updated_at = ?, state_dirty = 1 WHERE ${conditions.join(" AND ")}`,
			)
			.run(now, ...params);
		return { updated: Number(info.changes ?? 0) };
	}

	// ---------------- Agent Write-Back: Annotations & Digests ----------------

	async annotateArticle(idOrPrefix: string, input: AnnotateArticleInput): Promise<Article> {
		const existing = await this.getArticle(idOrPrefix);
		if (!existing) throw new Error(`Article not found: ${idOrPrefix}`);

		const score =
			input.score === undefined
				? existing.annotation.score
				: Math.max(1, Math.min(5, Math.round(input.score)));
		const tags =
			input.tags === undefined
				? existing.annotation.tags
				: Array.from(new Set(input.tags.map((t) => t.trim()).filter(Boolean)));
		const tldr = input.tldr !== undefined ? input.tldr.trim() : existing.annotation.tldr;
		const summary = input.summary !== undefined ? input.summary.trim() : existing.annotation.summary;
		const titleZh = input.titleZh !== undefined ? input.titleZh.trim() : existing.annotation.titleZh;
		const notes = input.notes !== undefined ? input.notes.trim() : existing.annotation.notes;
		const annotatedBy = input.annotatedBy?.trim() || existing.annotation.annotatedBy || "agent";
		const now = nowSec();

		this.db
			.prepare(
				`UPDATE articles
				 SET tldr = ?, summary = ?, score = ?, tags_json = ?, title_zh = ?, notes = ?,
					 annotated_by = ?, annotated_at = ?
				 WHERE id = ?`,
			)
			.run(tldr, summary, score, JSON.stringify(tags), titleZh, notes, annotatedBy, now, existing.id);

		const updated = await this.getArticle(existing.id);
		if (!updated) throw new Error("Failed to reload annotated article");
		return updated;
	}

	saveDigest(input: SaveDigestInput): Digest {
		const id = input.id?.trim() || randomUUID();
		const editionDate = input.editionDate?.trim() || new Date().toISOString().slice(0, 10);
		const kind = input.kind?.trim() || "daily";
		const articleIds = Array.from(new Set((input.articleIds || []).map((v) => v.trim()).filter(Boolean)));
		const createdBy = input.createdBy?.trim() || "agent";
		const now = nowSec();

		this.db
			.prepare(
				`INSERT INTO digests (id, title, edition_date, kind, content_md, article_ids_json, created_by, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
					 title = excluded.title,
					 edition_date = excluded.edition_date,
					 kind = excluded.kind,
					 content_md = excluded.content_md,
					 article_ids_json = excluded.article_ids_json,
					 created_by = excluded.created_by,
					 updated_at = excluded.updated_at`,
			)
			.run(id, input.title.trim(), editionDate, kind, input.contentMd.trim(), JSON.stringify(articleIds), createdBy, now, now);

		const saved = this.getDigest(id);
		if (!saved) throw new Error("Failed to load saved digest");
		return saved;
	}

	listDigests(options: { limit?: number; kind?: string } = {}): Digest[] {
		const conditions: string[] = [];
		const params: Array<string | number> = [];
		if (options.kind) {
			conditions.push("kind = ?");
			params.push(options.kind.trim());
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = Math.max(1, Math.min(100, options.limit ?? 20));
		const rows = this.db
			.prepare(`SELECT * FROM digests ${where} ORDER BY edition_date DESC, created_at DESC LIMIT ?`)
			.all(...params, limit) as Array<Record<string, unknown>>;

		return rows.map((r) => ({
			id: String(r.id),
			title: String(r.title),
			editionDate: String(r.edition_date),
			kind: String(r.kind),
			contentMd: String(r.content_md),
			articleIds: parseStringArrayJson(r.article_ids_json),
			createdBy: r.created_by == null ? null : String(r.created_by),
			createdAt: Number(r.created_at),
			updatedAt: Number(r.updated_at),
		}));
	}

	getDigest(idOrPrefix: string): Digest | null {
		const trimmed = idOrPrefix.trim();
		const r = this.db
			.prepare("SELECT * FROM digests WHERE id = ? OR id LIKE ? LIMIT 1")
			.get(trimmed, `${trimmed}%`) as Record<string, unknown> | undefined;
		if (!r) return null;
		return {
			id: String(r.id),
			title: String(r.title),
			editionDate: String(r.edition_date),
			kind: String(r.kind),
			contentMd: String(r.content_md),
			articleIds: parseStringArrayJson(r.article_ids_json),
			createdBy: r.created_by == null ? null : String(r.created_by),
			createdAt: Number(r.created_at),
			updatedAt: Number(r.updated_at),
		};
	}

	prune(
		options: {
			olderThanUnix?: number;
			includeUnread?: boolean;
			includeStarred?: boolean;
			includeAnnotated?: boolean;
			stripHtml?: boolean;
			vacuum?: boolean;
		} = {},
	): {
		strippedHtmlRows: number;
		deletedArticles: number;
		dbSizeBeforeBytes: number;
		dbSizeAfterBytes: number;
	} {
		const getDbSize = () =>
			this.config.dbPath !== ":memory:" && existsSync(this.config.dbPath)
				? statSync(this.config.dbPath).size
				: 0;
		const dbSizeBeforeBytes = getDbSize();

		let strippedHtmlRows = 0;
		if (options.stripHtml !== false) {
			const info = this.db.prepare("UPDATE articles SET content_html = '' WHERE content_html != ''").run();
			strippedHtmlRows = Number(info.changes ?? 0);
		}

		let deletedArticles = 0;
		if (typeof options.olderThanUnix === "number") {
			const conds = ["COALESCE(NULLIF(published_at, 0), fetched_at) < ?"];
			if (!options.includeUnread) conds.push("is_read = 1");
			if (!options.includeStarred) conds.push("is_starred = 0");
			if (!options.includeAnnotated) conds.push("annotated_at IS NULL");
			const info = this.db
				.prepare(`DELETE FROM articles WHERE ${conds.join(" AND ")}`)
				.run(options.olderThanUnix);
			deletedArticles = Number(info.changes ?? 0);
		}

		if (options.vacuum !== false) {
			this.db.exec("VACUUM;");
			if (this.config.dbPath !== ":memory:") {
				this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
			}
		}

		return {
			strippedHtmlRows,
			deletedArticles,
			dbSizeBeforeBytes,
			dbSizeAfterBytes: getDbSize(),
		};
	}
}
