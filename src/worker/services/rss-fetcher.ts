import { XMLParser } from "fast-xml-parser";
import { escapeHtmlText } from "../../shared/article-dom";
import type { Feed, FulltextMode, FulltextStatus } from "../../shared/types";
import { batchTranslateArticleTitles } from "./ai";
import { isSafeHttpUrl } from "./crypto";
import { evaluateFilterRules, incrementRuleMatchCounts, loadActiveFilterRules } from "./filter-rules";
import { extractFulltextForArticle } from "./fulltext";
import { createExcerpt, decodeHtmlEntities, htmlToPlainText, sanitizeHtml } from "./sanitizer";
import { getAppSettings } from "./settings";

export interface ParsedFeedItem {
	guid: string;
	title: string;
	url: string | null;
	author: string | null;
	publishedAt: number;
	contentHtml: string;
}

export interface ParsedFeedDocument {
	title: string;
	siteUrl: string | null;
	description: string | null;
	iconUrl: string | null;
	items: ParsedFeedItem[];
}

const xmlParser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
	textNodeName: "#text",
	cdataPropName: "#cdata",
	trimValues: true,
	parseTagValue: false,
	parseAttributeValue: false,
	stopNodes: ["feed.entry.content", "feed.entry.summary"],
});

const IMAGE_URL_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|svg|bmp|ico)(?:[?#]|$)/i;

function resolveFeedUrl(raw: string | null | undefined, baseUrl: string): string | null {
	if (!raw) return null;
	let trimmed = decodeHtmlEntities(raw).trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("//")) {
		trimmed = `https:${trimmed}`;
	}
	if (/^https?:\/\//i.test(trimmed)) {
		return isSafeHttpUrl(trimmed) ? trimmed : null;
	}
	try {
		const resolved = new URL(trimmed, baseUrl).toString();
		return isSafeHttpUrl(resolved) ? resolved : null;
	} catch {
		return null;
	}
}

function unwrapCdata(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith("<![CDATA[") && trimmed.endsWith("]]>")) {
		return trimmed.slice(9, -3).trim();
	}
	return trimmed;
}

function extractAtomBody(val: unknown): string {
	if (val == null) return "";
	if (typeof val === "string") {
		const unwrapped = unwrapCdata(val);
		return unwrapped !== val.trim() ? unwrapped : decodeHtmlEntities(unwrapped);
	}
	if (Array.isArray(val)) return extractAtomBody(val[0]);
	if (typeof val === "object") {
		const obj = val as Record<string, unknown>;
		const contentType = String(obj["@_type"] || "").toLowerCase().trim();
		const raw =
			typeof obj["#cdata"] === "string"
				? obj["#cdata"]
				: typeof obj["#text"] === "string"
					? obj["#text"]
					: "";
		if (!raw) return "";
		const trimmed = raw.trim();
		if (trimmed.startsWith("<![CDATA[") && trimmed.endsWith("]]>")) {
			return trimmed.slice(9, -3).trim();
		}
		if (contentType === "xhtml") {
			return trimmed;
		}
		return decodeHtmlEntities(trimmed);
	}
	return "";
}

function isImageMediaDescriptor(type: string | null | undefined, medium: string | null | undefined, url: string): boolean {
	const t = (type || "").toLowerCase().trim();
	const m = (medium || "").toLowerCase().trim();
	if (t.startsWith("image/")) return true;
	if (m === "image") return true;
	if (!t && !m && IMAGE_URL_EXT_RE.test(url)) return true;
	return false;
}

function extractMediaImagesFromNode(node: Record<string, unknown>, baseUrl: string): string[] {
	const primary: string[] = [];
	const secondary: string[] = [];

	const push = (target: string[], rawUrl: unknown) => {
		if (typeof rawUrl !== "string") return;
		const resolved = resolveFeedUrl(rawUrl, baseUrl);
		if (resolved && !primary.includes(resolved) && !secondary.includes(resolved)) {
			target.push(resolved);
		}
	};

	// 1. RSS <enclosure url="..." type="image/..." />
	for (const enc of toArray(node.enclosure)) {
		if (!enc || typeof enc !== "object") continue;
		const obj = enc as Record<string, unknown>;
		const url = typeof obj["@_url"] === "string" ? obj["@_url"].trim() : "";
		if (url && isImageMediaDescriptor(obj["@_type"] as string | undefined, undefined, url)) {
			push(primary, url);
		}
	}

	// 2. Atom <link rel="enclosure" type="image/..." href="..." />
	for (const link of toArray(node.link)) {
		if (!link || typeof link !== "object") continue;
		const obj = link as Record<string, unknown>;
		const rel = String(obj["@_rel"] || "").toLowerCase().trim();
		const href = typeof obj["@_href"] === "string" ? obj["@_href"].trim() : "";
		if (rel === "enclosure" && href && isImageMediaDescriptor(obj["@_type"] as string | undefined, undefined, href)) {
			push(primary, href);
		}
	}

	// 3. <media:content> and <media:group>
	const mediaContents = [...toArray(node["media:content"])];
	const mediaThumbnails = [...toArray(node["media:thumbnail"])];
	for (const grp of toArray(node["media:group"])) {
		if (!grp || typeof grp !== "object") continue;
		const g = grp as Record<string, unknown>;
		mediaContents.push(...toArray(g["media:content"]));
		mediaThumbnails.push(...toArray(g["media:thumbnail"]));
	}

	for (const mc of mediaContents) {
		if (!mc || typeof mc !== "object") continue;
		const obj = mc as Record<string, unknown>;
		const url = typeof obj["@_url"] === "string" ? obj["@_url"].trim() : "";
		if (url && isImageMediaDescriptor(obj["@_type"] as string | undefined, obj["@_medium"] as string | undefined, url)) {
			push(primary, url);
		}
	}

	for (const mt of mediaThumbnails) {
		if (!mt || typeof mt !== "object") continue;
		const obj = mt as Record<string, unknown>;
		const url = typeof obj["@_url"] === "string" ? obj["@_url"].trim() : "";
		if (url) push(secondary, url);
	}

	// 4. <itunes:image href="..." />
	for (const itImg of toArray(node["itunes:image"])) {
		if (typeof itImg === "string") {
			push(secondary, itImg);
		} else if (itImg && typeof itImg === "object") {
			const obj = itImg as Record<string, unknown>;
			push(secondary, obj["@_href"] || obj["@_url"] || extractText(obj));
		}
	}

	// 5. Item-level <image>
	if (node.image) {
		if (typeof node.image === "string") {
			push(secondary, node.image);
		} else if (typeof node.image === "object") {
			const obj = node.image as Record<string, unknown>;
			push(secondary, extractText(obj.url) || obj["@_href"] || obj["@_url"] || extractText(obj));
		}
	}

	return [...primary, ...secondary];
}

function contentContainsImageUrl(contentHtml: string, imageUrl: string): boolean {
	if (!contentHtml) return false;
	if (contentHtml.includes(imageUrl)) return true;
	const escaped = escapeHtmlText(imageUrl);
	if (contentHtml.includes(escaped)) return true;
	// Also compare protocol-agnostic form (http:// vs https://)
	const noProto = imageUrl.replace(/^https?:\/\//i, "//");
	if (contentHtml.includes(noProto) || contentHtml.includes(escapeHtmlText(noProto))) return true;
	return false;
}

function prependLeadImageIfMissing(contentHtml: string, imageUrls: string[], title: string): string {
	const leadUrl = imageUrls[0];
	if (!leadUrl || contentContainsImageUrl(contentHtml, leadUrl)) {
		return contentHtml;
	}
	const figure = `<figure><img src="${escapeHtmlText(leadUrl)}" alt="${escapeHtmlText(title)}" /></figure>`;
	return contentHtml ? `${figure}\n${contentHtml}` : figure;
}

function extractText(val: unknown): string {
	if (val == null) return "";
	if (typeof val === "string") return val.trim();
	if (typeof val === "number" || typeof val === "boolean") return String(val);
	if (Array.isArray(val)) return extractText(val[0]);
	if (typeof val === "object") {
		const obj = val as Record<string, unknown>;
		if (typeof obj["#cdata"] === "string") return obj["#cdata"].trim();
		if (typeof obj["#text"] === "string") return obj["#text"].trim();
		if (typeof obj["@_href"] === "string") return obj["@_href"].trim();
	}
	return "";
}

function toArray<T>(val: T | T[] | undefined | null): T[] {
	if (val == null) return [];
	return Array.isArray(val) ? val : [val];
}

function parseDateToUnix(raw: unknown): number {
	const str = extractText(raw);
	if (!str) return Math.floor(Date.now() / 1000);
	const ms = Date.parse(str);
	if (Number.isNaN(ms)) return Math.floor(Date.now() / 1000);
	return Math.floor(ms / 1000);
}

function extractAtomLink(links: unknown): string | null {
	const list = toArray(links);
	for (const item of list) {
		if (typeof item === "string") return item;
		if (item && typeof item === "object") {
			const obj = item as Record<string, unknown>;
			const rel = String(obj["@_rel"] || "alternate").toLowerCase();
			if (rel === "alternate" && typeof obj["@_href"] === "string") {
				return obj["@_href"].trim();
			}
		}
	}
	for (const item of list) {
		if (item && typeof item === "object") {
			const obj = item as Record<string, unknown>;
			if (typeof obj["@_href"] === "string") return obj["@_href"].trim();
		}
	}
	return null;
}

function buildFaviconUrl(siteUrl: string | null, feedUrl: string): string | null {
	try {
		const favicon = new URL("/favicon.ico", siteUrl || feedUrl).toString();
		return isSafeHttpUrl(favicon) ? favicon : null;
	} catch {
		return null;
	}
}

export function parseFeedText(rawText: string, feedUrl: string): ParsedFeedDocument {
	const trimmed = rawText.trim();

	// 1. JSON Feed 1.0 / 1.1
	if (trimmed.startsWith("{")) {
		const json = JSON.parse(trimmed) as {
			title?: string;
			home_page_url?: string;
			description?: string;
			icon?: string;
			favicon?: string;
			items?: Array<{
				id?: string;
				url?: string;
				external_url?: string;
				title?: string;
				content_html?: string;
				content_text?: string;
				summary?: string;
				image?: string;
				banner_image?: string;
				attachments?: Array<{ url?: string; mime_type?: string; title?: string }>;
				date_published?: string;
				date_modified?: string;
				author?: { name?: string };
				authors?: Array<{ name?: string }>;
			}>;
		};

		const siteUrl = resolveFeedUrl(json.home_page_url, feedUrl);
		const docBase = siteUrl || feedUrl;
		const items: ParsedFeedItem[] = (json.items || []).slice(0, 50).map((item, index) => {
			const url = resolveFeedUrl(item.url || item.external_url, docBase);
			const guid = item.id || url || `${feedUrl}#${index}`;
			const title = (item.title || "Untitled").trim();
			const rawContentHtml =
				item.content_html ||
				item.summary ||
				(item.content_text
					? item.content_text
							.split(/\n{2,}/)
							.map((para) => `<p>${escapeHtmlText(para).replace(/\n/g, "<br/>")}</p>`)
							.join("\n")
					: "");
			const itemBase = url || docBase;
			const mediaUrls: string[] = [];
			for (const candidate of [
				item.banner_image,
				item.image,
				...(item.attachments || [])
					.filter((a) => a.url && isImageMediaDescriptor(a.mime_type, undefined, a.url))
					.map((a) => a.url),
			]) {
				const resolved = resolveFeedUrl(candidate, itemBase);
				if (resolved && !mediaUrls.includes(resolved)) mediaUrls.push(resolved);
			}
			const contentHtml = prependLeadImageIfMissing(rawContentHtml, mediaUrls, title);
			const author = item.authors?.[0]?.name || item.author?.name || null;
			return {
				guid,
				title,
				url,
				author,
				publishedAt: parseDateToUnix(item.date_published || item.date_modified),
				contentHtml,
			};
		});

		const iconUrl =
			resolveFeedUrl(json.favicon, docBase) ||
			resolveFeedUrl(json.icon, docBase) ||
			buildFaviconUrl(siteUrl, feedUrl);

		return {
			title: (json.title || feedUrl).trim(),
			siteUrl,
			description: json.description?.trim() || null,
			iconUrl,
			items,
		};
	}

	// 2. XML: RSS 2.0 / Atom / RDF
	const doc = xmlParser.parse(trimmed) as Record<string, unknown>;

	// Atom
	if (doc.feed && typeof doc.feed === "object") {
		const feed = doc.feed as Record<string, unknown>;
		const siteUrl = resolveFeedUrl(extractAtomLink(feed.link), feedUrl);
		const docBase = siteUrl || feedUrl;
		const entries = toArray(feed.entry);
		const items: ParsedFeedItem[] = entries.slice(0, 50).map((entry, index) => {
			const e = entry as Record<string, unknown>;
			const url = resolveFeedUrl(extractAtomLink(e.link), docBase);
			const guid = extractText(e.id) || url || `${feedUrl}#${index}`;
			const title = extractText(e.title) || "Untitled";
			const authorObj = e.author as Record<string, unknown> | undefined;
			const author = authorObj ? extractText(authorObj.name) || extractText(authorObj) : null;
			const rawContentHtml = extractAtomBody(e.content) || extractAtomBody(e.summary) || "";
			const mediaUrls = extractMediaImagesFromNode(e, url || docBase);
			const contentHtml = prependLeadImageIfMissing(rawContentHtml, mediaUrls, title);
			return {
				guid,
				title,
				url,
				author: author || null,
				publishedAt: parseDateToUnix(e.published || e.updated),
				contentHtml,
			};
		});

		const iconUrl =
			resolveFeedUrl(extractText(feed.icon), docBase) ||
			resolveFeedUrl(extractText(feed.logo), docBase) ||
			buildFaviconUrl(siteUrl, feedUrl);

		return {
			title: extractText(feed.title) || feedUrl,
			siteUrl,
			description: extractText(feed.subtitle) || null,
			iconUrl,
			items,
		};
	}

	// RSS 2.0
	const rss = doc.rss as Record<string, unknown> | undefined;
	const channel = (rss?.channel || (doc["rdf:RDF"] as Record<string, unknown> | undefined)?.channel) as
		| Record<string, unknown>
		| undefined;
	if (channel) {
		const siteUrl = resolveFeedUrl(extractText(channel.link), feedUrl);
		const docBase = siteUrl || feedUrl;
		const rawItems = toArray(channel.item ?? (doc["rdf:RDF"] as Record<string, unknown> | undefined)?.item);
		const items: ParsedFeedItem[] = rawItems.slice(0, 50).map((entry, index) => {
			const item = entry as Record<string, unknown>;
			const url = resolveFeedUrl(extractText(item.link), docBase);
			const guid = extractText(item.guid) || url || `${feedUrl}#${index}`;
			const title = extractText(item.title) || "Untitled";
			const rawContentHtml =
				extractText(item["content:encoded"]) ||
				extractText(item.content) ||
				extractText(item.description) ||
				extractText(item.summary) ||
				"";
			const mediaUrls = extractMediaImagesFromNode(item, url || docBase);
			const contentHtml = prependLeadImageIfMissing(rawContentHtml, mediaUrls, title);
			const author =
				extractText(item["dc:creator"]) || extractText(item.author) || extractText(item.creator) || null;
			return {
				guid,
				title,
				url,
				author,
				publishedAt: parseDateToUnix(item.pubDate || item["dc:date"] || item.updated),
				contentHtml,
			};
		});

		const imageObj = channel.image as Record<string, unknown> | undefined;
		const iconUrl =
			resolveFeedUrl(imageObj ? extractText(imageObj.url) : "", docBase) ||
			buildFaviconUrl(siteUrl, feedUrl);

		return {
			title: extractText(channel.title) || feedUrl,
			siteUrl,
			description: extractText(channel.description) || null,
			iconUrl,
			items,
		};
	}

	throw new Error("Unsupported or invalid RSS/Atom/JSON Feed format");
}

export interface RefreshFeedResult {
	feedId: string;
	status: "updated" | "not_modified" | "error";
	insertedCount: number;
	updatedCount?: number;
	error?: string;
}

export interface RefreshFeedOptions {
	/** Bypass conditional GET headers (ETag / Last-Modified) to avoid 304 responses */
	force?: boolean;
	/** Re-write existing matched RSS articles' body HTML, excerpt, and reset fulltext_status to 'rss' */
	overwriteExisting?: boolean;
	/** Skip automatic fulltext extraction in the downstream workflow for articles touched by this refresh */
	skipFulltext?: boolean;
	/** True when triggered manually by the user rather than scheduled Cron polling */
	isManual?: boolean;
}

export const MIN_FETCH_INTERVAL_MIN = 5;
export const MAX_FETCH_INTERVAL_MIN = 1440;

export function clampFetchIntervalMin(minutes: number | null | undefined, fallback = 30): number {
	const raw = typeof minutes === "number" && Number.isFinite(minutes) ? minutes : fallback;
	return Math.min(MAX_FETCH_INTERVAL_MIN, Math.max(MIN_FETCH_INTERVAL_MIN, Math.round(raw)));
}

/**
 * Computes the next polling interval (in minutes) using true stateful adaptive backoff.
 * Derives the previous scheduled interval from `next_fetch_at - last_fetched_at` so no
 * extra D1 column is required:
 * - New/updated articles immediately reset to the feed's base `fetch_interval_min`.
 * - Quiet feeds (304 or 200 with 0 new items) gradually back off by 1.5x up to an adaptive ceiling:
 *   - Fast feeds (<= 15m base): up to 60m (or 6x base)
 *   - Standard/slow feeds (> 15m base): up to 360m / 6h (or 6x base, capped at 24h)
 * - Early manual refreshes (before `next_fetch_at`) do not prematurely penalize backoff.
 */
export function computeNextFetchIntervalMin(params: {
	baseIntervalMin: number | null | undefined;
	lastFetchedAt: number | null | undefined;
	nextFetchAt: number | null | undefined;
	errorCount: number | null | undefined;
	nowSec: number;
	hasChanges: boolean;
	isManual?: boolean;
}): number {
	const base = clampFetchIntervalMin(params.baseIntervalMin, 30);
	if (params.hasChanges) {
		return base;
	}

	const adaptiveCap = Math.min(
		MAX_FETCH_INTERVAL_MIN,
		base <= 15 ? Math.max(base * 6, 60) : Math.max(base * 6, 360),
	);

	// Recovering from errors resets baseline instead of inheriting error backoff
	const hasValidPreviousInterval =
		(params.errorCount ?? 0) === 0 &&
		params.lastFetchedAt != null &&
		params.nextFetchAt != null &&
		params.nextFetchAt > params.lastFetchedAt;

	const prevInterval = hasValidPreviousInterval
		? Math.min(
				adaptiveCap,
				Math.max(base, Math.round((params.nextFetchAt! - params.lastFetchedAt!) / 60)),
			)
		: base;

	// If manually triggered before the feed was even due, preserve current interval instead of stretching further
	if (params.isManual && params.nextFetchAt != null && params.nowSec < params.nextFetchAt) {
		return prevInterval;
	}

	return Math.min(adaptiveCap, Math.max(base, Math.ceil(prevInterval * 1.5)));
}

export function computeErrorBackoffMin(nextErrors: number, baseIntervalMin: number | null | undefined): number {
	const base = Math.max(clampFetchIntervalMin(baseIntervalMin, 30), 15);
	const exponent = Math.max(0, nextErrors - 1);
	return Math.min(Math.round(base * Math.pow(2, exponent)), MAX_FETCH_INTERVAL_MIN);
}

export async function refreshFeed(
	env: Env,
	feed: Feed,
	options: RefreshFeedOptions = {},
): Promise<RefreshFeedResult> {
	const now = Math.floor(Date.now() / 1000);
	const force = Boolean(options.force || options.overwriteExisting);
	const overwriteExisting = Boolean(options.overwriteExisting);
	const skipFulltext = Boolean(options.skipFulltext);
	const isManual = Boolean(options.isManual);

	if (feed.type !== "rss") {
		return { feedId: feed.id, status: "not_modified", insertedCount: 0, updatedCount: 0 };
	}

	if (!isSafeHttpUrl(feed.feed_url)) {
		return { feedId: feed.id, status: "error", insertedCount: 0, updatedCount: 0, error: "Unsafe feed URL" };
	}

	const headers: Record<string, string> = {
		"User-Agent": "cf-rss/1.0 (+https://developers.cloudflare.com/workers/)",
		Accept: "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml, */*",
	};
	if (!force) {
		if (feed.etag) headers["If-None-Match"] = feed.etag;
		if (feed.last_modified) headers["If-Modified-Since"] = feed.last_modified;
	}

	try {
		const res = await fetch(feed.feed_url, {
			headers,
			redirect: "follow",
			signal: AbortSignal.timeout(10_000),
		});

		if (res.status === 304) {
			const nextInterval = computeNextFetchIntervalMin({
				baseIntervalMin: feed.fetch_interval_min,
				lastFetchedAt: feed.last_fetched_at,
				nextFetchAt: feed.next_fetch_at,
				errorCount: feed.error_count,
				nowSec: now,
				hasChanges: false,
				isManual,
			});
			const nextFetchAt = now + nextInterval * 60;
			await env.DB.prepare(
				"UPDATE feeds SET last_fetched_at = ?, next_fetch_at = ?, error_count = 0, last_error = NULL, updated_at = ? WHERE id = ?",
			)
				.bind(now, nextFetchAt, now, feed.id)
				.run();
			return { feedId: feed.id, status: "not_modified", insertedCount: 0, updatedCount: 0 };
		}

		if (!res.ok) {
			throw new Error(`HTTP ${res.status} ${res.statusText}`);
		}

		const bodyText = await res.text();
		const parsed = parseFeedText(bodyText, feed.feed_url);
		const etag = res.headers.get("etag") || (force ? null : feed.etag);
		const lastModified = res.headers.get("last-modified") || (force ? null : feed.last_modified);

		let insertedCount = 0;
		let updatedCount = 0;
		const newArticles: Array<{ id: string; title: string }> = [];
		const workflowArticles: Array<{ id: string; isResync: boolean }> = [];
		const [settings, activeRules] =
			parsed.items.length > 0
				? await Promise.all([getAppSettings(env), loadActiveFilterRules(env)])
				: [null, []];
		const ruleHitCounts = new Map<string, number>();
		const willAutoSummarize = Boolean(feed.ai_summary_enabled === 1 && settings?.ai_enabled === "true");
		const willRunFulltext = !skipFulltext && feed.fulltext_mode !== "off";
		const needsWorkflow = Boolean(willRunFulltext || willAutoSummarize || feed.auto_translate === 1);

		for (const item of parsed.items) {
			const existing = await env.DB.prepare(
				"SELECT id, content_r2_key, translation_r2_key FROM articles WHERE feed_id = ? AND guid = ?",
			)
				.bind(feed.id, item.guid)
				.first<{ id: string; content_r2_key: string | null; translation_r2_key: string | null }>();

			if (existing) {
				if (!overwriteExisting) continue;

				const sanitized = await sanitizeHtml(item.contentHtml, {
					baseUrl: item.url || parsed.siteUrl || feed.site_url || feed.feed_url,
					articleTitle: item.title,
				});
				const contentKey = existing.content_r2_key || `articles/${feed.id}/${existing.id}/content.html`;
				await env.BUCKET.put(contentKey, sanitized, {
					httpMetadata: { contentType: "text/html; charset=utf-8" },
				});
				if (existing.translation_r2_key) {
					await env.BUCKET.delete(existing.translation_r2_key).catch(() => {});
				}

				const excerpt = createExcerpt(sanitized);
				await env.DB.prepare(
					`UPDATE articles SET
						title = ?,
						url = COALESCE(?, url),
						author = COALESCE(?, author),
						excerpt = ?,
						content_r2_key = ?,
						fulltext_status = 'rss',
						translation_r2_key = NULL,
						ai_tldr = NULL,
						ai_points_json = NULL,
						ai_tags_json = NULL,
						ai_score = NULL,
						ai_error = NULL,
						ai_status = ?
					 WHERE id = ?`,
				)
					.bind(
						item.title,
						item.url,
						item.author,
						excerpt,
						contentKey,
						willAutoSummarize ? "pending" : "skipped",
						existing.id,
					)
					.run();

				updatedCount++;
				workflowArticles.push({ id: existing.id, isResync: true });
				continue;
			}

			const articleId = crypto.randomUUID();

			// Zero-AI pre-ingest rule evaluation
			const ruleEval =
				activeRules.length > 0
					? evaluateFilterRules(
							activeRules,
							{
								title: item.title,
								contentText: htmlToPlainText(item.contentHtml).slice(0, 2000),
								author: item.author,
								url: item.url,
							},
							{ feedId: feed.id, folderId: feed.folder_id },
						)
					: { action: null, rule: null };

			if (ruleEval.rule) {
				ruleHitCounts.set(ruleEval.rule.id, (ruleHitCounts.get(ruleEval.rule.id) ?? 0) + 1);
			}

			if (ruleEval.action === "mute") {
				// Store lightweight muted stub in D1 to prevent repeated re-ingestion, skipping R2/Workflow/AI completely
				const mutedExcerpt = htmlToPlainText(item.contentHtml).slice(0, 220);
				await env.DB.prepare(
					`INSERT OR IGNORE INTO articles (
						id, feed_id, guid, url, title, author, published_at, fetched_at,
						excerpt, content_r2_key, fulltext_status, ai_status,
						is_read, is_muted, is_boosted, matched_rule_id
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'rss', 'skipped', 1, 1, 0, ?)`,
				)
					.bind(
						articleId,
						feed.id,
						item.guid,
						item.url,
						item.title,
						item.author,
						item.publishedAt,
						now,
						mutedExcerpt,
						ruleEval.rule?.id ?? null,
					)
					.run();
				continue;
			}

			const isBoosted = ruleEval.action === "boost" ? 1 : 0;
			const sanitized = await sanitizeHtml(item.contentHtml, {
				baseUrl: item.url || parsed.siteUrl || feed.site_url || feed.feed_url,
				articleTitle: item.title,
			});

			const contentKey = `articles/${feed.id}/${articleId}/content.html`;
			await env.BUCKET.put(contentKey, sanitized, {
				httpMetadata: { contentType: "text/html; charset=utf-8" },
			});

			const excerpt = createExcerpt(sanitized);
			await env.DB.prepare(
				`INSERT OR IGNORE INTO articles (
					id, feed_id, guid, url, title, author, published_at, fetched_at,
					excerpt, content_r2_key, fulltext_status, ai_status,
					is_muted, is_boosted, matched_rule_id
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rss', ?, 0, ?, ?)`,
			)
				.bind(
					articleId,
					feed.id,
					item.guid,
					item.url,
					item.title,
					item.author,
					item.publishedAt,
					now,
					excerpt,
					contentKey,
					willAutoSummarize ? "pending" : "skipped",
					isBoosted,
					ruleEval.rule?.id ?? null,
				)
				.run();

			insertedCount++;
			newArticles.push({ id: articleId, title: item.title });
			workflowArticles.push({ id: articleId, isResync: false });
		}

		if (ruleHitCounts.size > 0) {
			await incrementRuleMatchCounts(env, ruleHitCounts).catch(() => {});
		}

		// Adaptive polling interval: active feeds stay at base frequency; quiet feeds stretch up to 1h (fast) / 6h (standard)
		const nextIntervalMin = computeNextFetchIntervalMin({
			baseIntervalMin: feed.fetch_interval_min,
			lastFetchedAt: feed.last_fetched_at,
			nextFetchAt: feed.next_fetch_at,
			errorCount: feed.error_count,
			nowSec: now,
			hasChanges: insertedCount > 0 || updatedCount > 0,
			isManual,
		});
		const nextFetchAt = now + nextIntervalMin * 60;

		await env.DB.prepare(
			`UPDATE feeds SET
				title = CASE WHEN title = feed_url THEN ? ELSE title END,
				site_url = COALESCE(site_url, ?),
				description = COALESCE(description, ?),
				icon_url = COALESCE(icon_url, ?),
				etag = ?,
				last_modified = ?,
				last_fetched_at = ?,
				next_fetch_at = ?,
				error_count = 0,
				last_error = NULL,
				updated_at = ?
			WHERE id = ?`,
		)
			.bind(
				parsed.title,
				parsed.siteUrl,
				parsed.description,
				parsed.iconUrl,
				etag,
				lastModified,
				now,
				nextFetchAt,
				now,
				feed.id,
			)
			.run();

		// Skip Workflow entirely for pure fast-news feeds (`fulltext_mode='off'` & `ai_summary_enabled=0`)
		// to save Workflows steps, Browser Run minutes, and Workers AI Neurons.
		if (needsWorkflow) {
			for (const art of workflowArticles.slice(0, 15)) {
				try {
					await env.ARTICLE_PIPELINE.create({
						id: art.isResync ? `art-re-${art.id.slice(0, 18)}-${now}` : `art-${art.id}`,
						params: {
							articleId: art.id,
							feedId: feed.id,
							...(skipFulltext ? { skipFulltext: true } : {}),
						},
					});
				} catch (wfErr) {
					console.error(
						JSON.stringify({
							message: "failed to enqueue article workflow",
							articleId: art.id,
							error: wfErr instanceof Error ? wfErr.message : String(wfErr),
						}),
					);
				}
			}
		}

		// For fast-news feeds without per-article AI summaries, pack up to 20 foreign titles into 1 cheap batch LLM call
		if (!willAutoSummarize && newArticles.length > 0 && settings?.batch_title_translate === "true") {
			try {
				await batchTranslateArticleTitles(env, newArticles.slice(0, 20));
			} catch (btErr) {
				console.error(
					JSON.stringify({
						message: "batch title translation failed during refresh",
						feedId: feed.id,
						error: btErr instanceof Error ? btErr.message : String(btErr),
					}),
				);
			}
		}

		return { feedId: feed.id, status: "updated", insertedCount, updatedCount };
	} catch (err) {
		const errorMsg = err instanceof Error ? err.message : String(err);
		const nextErrors = (feed.error_count || 0) + 1;
		// Exponential backoff starting from max(baseInterval, 15m), capped at 24h
		const backoffMinutes = computeErrorBackoffMin(nextErrors, feed.fetch_interval_min);
		const nextFetchAt = now + backoffMinutes * 60;

		await env.DB.prepare(
			"UPDATE feeds SET error_count = ?, last_error = ?, last_fetched_at = ?, next_fetch_at = ?, updated_at = ? WHERE id = ?",
		)
			.bind(nextErrors, errorMsg.slice(0, 500), now, nextFetchAt, now, feed.id)
			.run();

		console.error(JSON.stringify({ message: "feed refresh failed", feedId: feed.id, url: feed.feed_url, error: errorMsg }));
		return { feedId: feed.id, status: "error", insertedCount: 0, error: errorMsg };
	}
}

export async function refreshDueFeeds(env: Env, batchLimit = 12): Promise<RefreshFeedResult[]> {
	const now = Math.floor(Date.now() / 1000);
	const { results } = await env.DB.prepare(
		`SELECT * FROM feeds
		 WHERE type = 'rss' AND is_paused = 0 AND next_fetch_at <= ?
		 ORDER BY next_fetch_at ASC
		 LIMIT ?`,
	)
		.bind(now, batchLimit)
		.all<Feed>();

	if (results.length === 0) return [];

	const settled = await Promise.allSettled(results.map((feed) => refreshFeed(env, feed)));
	return settled.map((item, idx) =>
		item.status === "fulfilled"
			? item.value
			: {
					feedId: results[idx].id,
					status: "error",
					insertedCount: 0,
					error: item.reason instanceof Error ? item.reason.message : String(item.reason),
				},
	);
}

export function findMatchingFeedItem(
	items: ParsedFeedItem[],
	guid: string,
	url: string | null,
): ParsedFeedItem | null {
	const byGuid = items.find((item) => item.guid === guid);
	if (byGuid) return byGuid;
	const normalizedUrl = url?.trim();
	if (normalizedUrl) {
		const byUrl = items.find((item) => item.url?.trim() === normalizedUrl);
		if (byUrl) return byUrl;
	}
	return null;
}

export interface RefreshSingleArticleResult {
	updated: boolean;
	source: "rss" | "fulltext" | "browser" | "none";
	status: FulltextStatus;
	message?: string;
}

export async function refreshSingleArticle(env: Env, articleId: string): Promise<RefreshSingleArticleResult | null> {
	const row = await env.DB.prepare(
		`SELECT a.id, a.feed_id, a.guid, a.url, a.title, a.content_r2_key, a.translation_r2_key, a.fulltext_status,
			f.type AS feed_type, f.feed_url, f.site_url, f.fulltext_mode
		 FROM articles a
		 JOIN feeds f ON f.id = a.feed_id
		 WHERE a.id = ?`,
	)
		.bind(articleId)
		.first<{
			id: string;
			feed_id: string;
			guid: string;
			url: string | null;
			title: string;
			content_r2_key: string | null;
			translation_r2_key: string | null;
			fulltext_status: FulltextStatus;
			feed_type: Feed["type"];
			feed_url: string;
			site_url: string | null;
			fulltext_mode: FulltextMode;
		}>();

	if (!row) return null;

	if (row.feed_type !== "rss") {
		if (row.url) {
			const ft = await extractFulltextForArticle(env, articleId, { force: true });
			if (ft.updated) {
				return {
					updated: true,
					source: ft.status === "browser" ? "browser" : "fulltext",
					status: ft.status,
				};
			}
		}
		return {
			updated: false,
			source: "none",
			status: row.fulltext_status,
			message: "Newsletter 文章无法从 RSS 重新拉取",
		};
	}

	let rssRestored = false;
	let rssError: string | null = null;

	if (isSafeHttpUrl(row.feed_url)) {
		try {
			const res = await fetch(row.feed_url, {
				headers: {
					"User-Agent": "cf-rss/1.0 (+https://developers.cloudflare.com/workers/)",
					Accept: "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml, */*",
				},
				redirect: "follow",
				signal: AbortSignal.timeout(10_000),
			});
			if (!res.ok) {
				rssError = `HTTP ${res.status} ${res.statusText}`;
			} else {
				const parsed = parseFeedText(await res.text(), row.feed_url);
				const matched = findMatchingFeedItem(parsed.items, row.guid, row.url);
				if (matched) {
					const sanitized = await sanitizeHtml(matched.contentHtml, {
						baseUrl: matched.url || parsed.siteUrl || row.site_url || row.feed_url,
						articleTitle: matched.title,
					});
					const contentKey = row.content_r2_key || `articles/${row.feed_id}/${row.id}/content.html`;
					await env.BUCKET.put(contentKey, sanitized, {
						httpMetadata: { contentType: "text/html; charset=utf-8" },
					});
					if (row.translation_r2_key) {
						await env.BUCKET.delete(row.translation_r2_key).catch(() => {});
					}
					const excerpt = createExcerpt(sanitized);
					await env.DB.prepare(
						`UPDATE articles SET
							title = ?,
							url = COALESCE(?, url),
							author = COALESCE(?, author),
							excerpt = ?,
							content_r2_key = ?,
							fulltext_status = 'rss',
							translation_r2_key = NULL,
							ai_error = NULL
						 WHERE id = ?`,
					)
						.bind(matched.title, matched.url, matched.author, excerpt, contentKey, row.id)
						.run();
					rssRestored = true;
				}
			}
		} catch (err) {
			rssError = err instanceof Error ? err.message : String(err);
		}
	}

	if (row.fulltext_mode === "off") {
		if (rssRestored) {
			return { updated: true, source: "rss", status: "rss" };
		}
		return {
			updated: false,
			source: "none",
			status: row.fulltext_status,
			message: rssError
				? `拉取 RSS 失败：${rssError}`
				: "该文章已不在当前 RSS 列表中（可点击「抓全文」或打开原文）",
		};
	}

	const ft = await extractFulltextForArticle(env, articleId, {
		force: !rssRestored,
		preferBrowser: row.fulltext_mode === "browser",
	});

	if (ft.updated) {
		return {
			updated: true,
			source: ft.status === "browser" ? "browser" : "fulltext",
			status: ft.status,
		};
	}

	if (rssRestored) {
		return { updated: true, source: "rss", status: "rss" };
	}

	return {
		updated: false,
		source: "none",
		status: ft.status,
		message: rssError
			? `刷新失败（RSS：${rssError}，且未能抓取到有效正文）`
			: "该文章已不在当前 RSS 列表中，且未能抓取到有效正文",
	};
}

export interface OpmlOutlineItem {
	title: string;
	feedUrl: string;
	siteUrl: string | null;
	folderName: string | null;
}

export function parseOpml(opmlXml: string): OpmlOutlineItem[] {
	const doc = xmlParser.parse(opmlXml) as {
		opml?: { body?: { outline?: unknown } };
	};
	const rootOutlines = toArray(doc.opml?.body?.outline);
	const items: OpmlOutlineItem[] = [];

	function walk(node: unknown, currentFolder: string | null) {
		if (!node || typeof node !== "object") return;
		const obj = node as Record<string, unknown>;
		const xmlUrl = typeof obj["@_xmlUrl"] === "string" ? obj["@_xmlUrl"].trim() : "";
		const title = String(obj["@_title"] || obj["@_text"] || "").trim();
		const htmlUrl = typeof obj["@_htmlUrl"] === "string" ? obj["@_htmlUrl"].trim() : null;

		if (xmlUrl) {
			items.push({
				title: title || xmlUrl,
				feedUrl: xmlUrl,
				siteUrl: htmlUrl,
				folderName: currentFolder,
			});
			return;
		}

		const children = toArray(obj.outline);
		const folder = title || currentFolder;
		for (const child of children) {
			walk(child, folder);
		}
	}

	for (const node of rootOutlines) {
		walk(node, null);
	}

	return items;
}

function escapeXml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

export function generateOpml(
	folders: Array<{ id: string; name: string }>,
	feeds: Array<{ folder_id: string | null; type: string; title: string; feed_url: string; site_url: string | null }>,
): string {
	const rssFeeds = feeds.filter((f) => f.type === "rss");
	const folderMap = new Map(folders.map((f) => [f.id, f.name]));
	const grouped = new Map<string, typeof rssFeeds>();

	for (const feed of rssFeeds) {
		const group = (feed.folder_id && folderMap.get(feed.folder_id)) || "";
		const list = grouped.get(group) || [];
		list.push(feed);
		grouped.set(group, list);
	}

	const lines: string[] = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<opml version="2.0">',
		"  <head>",
		"    <title>cf-rss Subscriptions</title>",
		`    <dateCreated>${new Date().toUTCString()}</dateCreated>`,
		"  </head>",
		"  <body>",
	];

	for (const [folderName, list] of grouped.entries()) {
		if (folderName) {
			lines.push(`    <outline text="${escapeXml(folderName)}" title="${escapeXml(folderName)}">`);
			for (const f of list) {
				lines.push(
					`      <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.feed_url)}"${f.site_url ? ` htmlUrl="${escapeXml(f.site_url)}"` : ""} />`,
				);
			}
			lines.push("    </outline>");
		} else {
			for (const f of list) {
				lines.push(
					`    <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.feed_url)}"${f.site_url ? ` htmlUrl="${escapeXml(f.site_url)}"` : ""} />`,
				);
			}
		}
	}

	lines.push("  </body>", "</opml>");
	return lines.join("\n");
}
