import { XMLParser } from "fast-xml-parser";
import { escapeHtmlText } from "../../shared/article-dom";
import type { AppSettings, DedupMatchReason, Feed, FilterRule, FulltextMode, FulltextStatus } from "../../shared/types";
import { batchTranslateArticleTitles } from "./ai";
import { isSafeHttpUrl } from "./crypto";
import {
	type DedupFeedMeta,
	type DedupIncomingItem,
	extractCommentsUrl,
	matchAndClusterBatch,
	promoteClusterCanonical,
	runSemanticDedupBatch,
} from "./dedup";
import { evaluateFilterRules, incrementRuleMatchCounts, loadActiveFilterRules } from "./filter-rules";
import { extractFulltextForArticle } from "./fulltext";
import { createExcerpt, decodeHtmlEntities, htmlToPlainText, sanitizeHtml } from "./sanitizer";
import { getAppSettings } from "./settings";

export interface ParsedFeedItem {
	guid: string;
	title: string;
	url: string | null;
	commentsUrl?: string | null;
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

function extractAtomCommentsLink(links: unknown, baseUrl: string): string | null {
	const list = toArray(links);
	for (const item of list) {
		if (item && typeof item === "object") {
			const obj = item as Record<string, unknown>;
			const rel = String(obj["@_rel"] || "").toLowerCase().trim();
			if (rel === "replies" && typeof obj["@_href"] === "string") {
				const resolved = resolveFeedUrl(obj["@_href"], baseUrl);
				if (resolved) return resolved;
			}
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
			const commentsUrl = extractCommentsUrl({ url, contentHtml });
			return {
				guid,
				title,
				url,
				commentsUrl,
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
			const rawCommentsUrl = extractAtomCommentsLink(e.link, docBase);
			const commentsUrl = extractCommentsUrl({ url, commentsUrl: rawCommentsUrl, contentHtml });
			return {
				guid,
				title,
				url,
				commentsUrl,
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
			const rawCommentsUrl = resolveFeedUrl(extractText(item.comments), docBase);
			const commentsUrl = extractCommentsUrl({ url, commentsUrl: rawCommentsUrl, contentHtml });
			return {
				guid,
				title,
				url,
				commentsUrl,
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
	dedupedCount?: number;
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
	/** Whether to run the Layer 3 semantic barrier before enqueueing Workflows (default true) */
	runSemanticBarrier?: boolean;
	/** Optional cap on Vectorize queries in Stage B.5 */
	maxVectorizeQueries?: number;
}

export const MIN_FETCH_INTERVAL_MIN = 5;
export const MAX_FETCH_INTERVAL_MIN = 1440;

const MAX_D1_IN_PARAMS = 80;
const MAX_D1_BATCH_STATEMENTS = 90;

function chunkList<T>(items: T[], size: number): T[][] {
	const chunks: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		chunks.push(items.slice(i, i + size));
	}
	return chunks;
}

async function executeBatchChunked(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
	if (statements.length === 0) return;
	for (const chunk of chunkList(statements, MAX_D1_BATCH_STATEMENTS)) {
		await db.batch(chunk);
	}
}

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

type StageAFetchOutcome =
	| {
			kind: "skipped";
			feed: Feed;
			result: RefreshFeedResult;
	  }
	| {
			kind: "not_modified";
			feed: Feed;
			nextFetchAt: number;
	  }
	| {
			kind: "error";
			feed: Feed;
			errorMsg: string;
			nextErrors: number;
			nextFetchAt: number;
			persistError: boolean;
	  }
	| {
			kind: "parsed";
			feed: Feed;
			parsed: ParsedFeedDocument;
			etag: string | null;
			lastModified: string | null;
	  };

/**
 * Stage A: Pure network fetch + RSS/Atom/JSON parse for a single feed (no DB/R2/Workflow side effects).
 */
async function fetchAndParseFeed(
	feed: Feed,
	options: RefreshFeedOptions,
	now: number,
): Promise<StageAFetchOutcome> {
	const force = Boolean(options.force || options.overwriteExisting);
	const isManual = Boolean(options.isManual);

	if (feed.type !== "rss") {
		return {
			kind: "skipped",
			feed,
			result: { feedId: feed.id, status: "not_modified", insertedCount: 0, updatedCount: 0, dedupedCount: 0 },
		};
	}

	if (!isSafeHttpUrl(feed.feed_url)) {
		return {
			kind: "error",
			feed,
			errorMsg: "Unsafe feed URL",
			nextErrors: feed.error_count || 0,
			nextFetchAt: feed.next_fetch_at,
			persistError: false,
		};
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
			return {
				kind: "not_modified",
				feed,
				nextFetchAt: now + nextInterval * 60,
			};
		}

		if (!res.ok) {
			throw new Error(`HTTP ${res.status} ${res.statusText}`);
		}

		const bodyText = await res.text();
		const parsed = parseFeedText(bodyText, feed.feed_url);
		const etag = res.headers.get("etag") || (force ? null : feed.etag);
		const lastModified = res.headers.get("last-modified") || (force ? null : feed.last_modified);

		return {
			kind: "parsed",
			feed,
			parsed,
			etag,
			lastModified,
		};
	} catch (err) {
		const errorMsg = err instanceof Error ? err.message : String(err);
		const nextErrors = (feed.error_count || 0) + 1;
		const backoffMinutes = computeErrorBackoffMin(nextErrors, feed.fetch_interval_min);
		console.error(
			JSON.stringify({ message: "feed refresh failed", feedId: feed.id, url: feed.feed_url, error: errorMsg }),
		);
		return {
			kind: "error",
			feed,
			errorMsg,
			nextErrors,
			nextFetchAt: now + backoffMinutes * 60,
			persistError: true,
		};
	}
}

interface StagedNewArticle {
	articleId: string;
	feed: Feed;
	parsed: ParsedFeedDocument;
	item: ParsedFeedItem;
	isBoosted: number;
	matchedRuleId: string | null;
	willAutoSummarize: boolean;
}

interface FeedStageState {
	feed: Feed;
	parsed: ParsedFeedDocument;
	etag: string | null;
	lastModified: string | null;
	willAutoSummarize: boolean;
	willRunFulltext: boolean;
	needsWorkflow: boolean;
	insertedCount: number;
	updatedCount: number;
	dedupedCount: number;
	workflowArticles: Array<{ id: string; isResync: boolean }>;
	newArticles: Array<{ id: string; title: string }>;
}

/**
 * Stage B -> Stage B.5 -> Stage C barrier across one or more fetched feeds:
 * - Batches existing-GUID lookups, pre-ingest filter rules, cross-feed Layer 1+2 dedup,
 *   R2 writes (skipped for exact duplicates without richer content), and D1 inserts.
 * - Optionally runs Stage B.5 semantic dedup with a dynamic subrequest budget.
 * - Stage C enqueues Workflows & batch title translations ONLY for surviving canonicals.
 */
async function processFetchedFeedsBatch(
	env: Env,
	outcomes: StageAFetchOutcome[],
	options: RefreshFeedOptions,
	now: number,
): Promise<RefreshFeedResult[]> {
	const overwriteExisting = Boolean(options.overwriteExisting);
	const skipFulltext = Boolean(options.skipFulltext);
	const isManual = Boolean(options.isManual);

	const resultsByFeedId = new Map<string, RefreshFeedResult>();
	const feedUpdateStatements: D1PreparedStatement[] = [];
	const parsedOutcomes: Array<Extract<StageAFetchOutcome, { kind: "parsed" }>> = [];
	let networkFetchCount = 0;

	for (const outcome of outcomes) {
		if (outcome.kind === "skipped") {
			resultsByFeedId.set(outcome.feed.id, outcome.result);
		} else if (outcome.kind === "not_modified") {
			networkFetchCount++;
			feedUpdateStatements.push(
				env.DB.prepare(
					"UPDATE feeds SET last_fetched_at = ?, next_fetch_at = ?, error_count = 0, last_error = NULL, updated_at = ? WHERE id = ?",
				).bind(now, outcome.nextFetchAt, now, outcome.feed.id),
			);
			resultsByFeedId.set(outcome.feed.id, {
				feedId: outcome.feed.id,
				status: "not_modified",
				insertedCount: 0,
				updatedCount: 0,
				dedupedCount: 0,
			});
		} else if (outcome.kind === "error") {
			if (outcome.persistError) {
				networkFetchCount++;
				feedUpdateStatements.push(
					env.DB.prepare(
						"UPDATE feeds SET error_count = ?, last_error = ?, last_fetched_at = ?, next_fetch_at = ?, updated_at = ? WHERE id = ?",
					).bind(
						outcome.nextErrors,
						outcome.errorMsg.slice(0, 500),
						now,
						outcome.nextFetchAt,
						now,
						outcome.feed.id,
					),
				);
			}
			resultsByFeedId.set(outcome.feed.id, {
				feedId: outcome.feed.id,
				status: "error",
				insertedCount: 0,
				updatedCount: 0,
				dedupedCount: 0,
				error: outcome.errorMsg,
			});
		} else {
			networkFetchCount++;
			parsedOutcomes.push(outcome);
		}
	}

	if (parsedOutcomes.length === 0) {
		await executeBatchChunked(env.DB, feedUpdateStatements);
		return outcomes.map(
			(o) =>
				resultsByFeedId.get(o.feed.id) || {
					feedId: o.feed.id,
					status: "not_modified",
					insertedCount: 0,
					updatedCount: 0,
					dedupedCount: 0,
				},
		);
	}

	const hasAnyItems = parsedOutcomes.some((o) => o.parsed.items.length > 0);
	let settings: AppSettings | null = null;
	let activeRules: FilterRule[] = [];
	if (hasAnyItems) {
		[settings, activeRules] = await Promise.all([getAppSettings(env), loadActiveFilterRules(env)]);
	}

	const ruleHitCounts = new Map<string, number>();
	const feedStates = new Map<string, FeedStageState>();
	const feedsById = new Map<string, DedupFeedMeta>();
	const mutedStatements: D1PreparedStatement[] = [];
	const overwriteStatements: D1PreparedStatement[] = [];
	const stagedNewItems: StagedNewArticle[] = [];

	// 1. Per-feed batched existing-GUID check, overwriteExisting updates, and filter-rule evaluation
	for (const entry of parsedOutcomes) {
		const { feed, parsed, etag, lastModified } = entry;
		const willAutoSummarize = Boolean(feed.ai_summary_enabled === 1 && settings?.ai_enabled === "true");
		const willRunFulltext = !skipFulltext && feed.fulltext_mode !== "off";
		const needsWorkflow = Boolean(willRunFulltext || willAutoSummarize || feed.auto_translate === 1);

		const state: FeedStageState = {
			feed,
			parsed,
			etag,
			lastModified,
			willAutoSummarize,
			willRunFulltext,
			needsWorkflow,
			insertedCount: 0,
			updatedCount: 0,
			dedupedCount: 0,
			workflowArticles: [],
			newArticles: [],
		};
		feedStates.set(feed.id, state);
		feedsById.set(feed.id, {
			id: feed.id,
			type: feed.type,
			tier: feed.tier || "normal",
			feed_url: feed.feed_url,
			site_url: feed.site_url || parsed.siteUrl,
			dedup_mode: feed.dedup_mode ?? "inherit",
			source_role: feed.source_role ?? "auto",
			title: feed.title,
		});

		// Deduplicate items by guid within the same XML document
		const seenGuids = new Set<string>();
		const uniqueItems: ParsedFeedItem[] = [];
		for (const item of parsed.items) {
			if (!seenGuids.has(item.guid)) {
				seenGuids.add(item.guid);
				uniqueItems.push(item);
			}
		}

		// Batch-query existing rows by (feed_id, guid)
		const existingByGuid = new Map<
			string,
			{ id: string; guid: string; content_r2_key: string | null; translation_r2_key: string | null }
		>();
		const guids = uniqueItems.map((i) => i.guid);
		for (const chunk of chunkList(guids, MAX_D1_IN_PARAMS)) {
			const placeholders = chunk.map(() => "?").join(",");
			const { results: existingRows } = await env.DB.prepare(
				`SELECT id, guid, content_r2_key, translation_r2_key
				 FROM articles
				 WHERE feed_id = ? AND guid IN (${placeholders})`,
			)
				.bind(feed.id, ...chunk)
				.all<{ id: string; guid: string; content_r2_key: string | null; translation_r2_key: string | null }>();
			for (const row of existingRows) {
				existingByGuid.set(row.guid, row);
			}
		}

		for (const item of uniqueItems) {
			const existing = existingByGuid.get(item.guid);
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
				overwriteStatements.push(
					env.DB.prepare(
						`UPDATE articles SET
							title = ?,
							url = COALESCE(?, url),
							comments_url = COALESCE(?, comments_url),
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
					).bind(
						item.title,
						item.url,
						item.commentsUrl ?? null,
						item.author,
						excerpt,
						contentKey,
						willAutoSummarize ? "pending" : "skipped",
						existing.id,
					),
				);

				state.updatedCount++;
				state.workflowArticles.push({ id: existing.id, isResync: true });
				continue;
			}

			const articleId = crypto.randomUUID();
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
				const mutedExcerpt = htmlToPlainText(item.contentHtml).slice(0, 220);
				mutedStatements.push(
					env.DB.prepare(
						`INSERT OR IGNORE INTO articles (
							id, feed_id, guid, url, comments_url, title, author, published_at, fetched_at,
							excerpt, content_r2_key, fulltext_status, ai_status,
							is_read, is_muted, is_boosted, matched_rule_id, semantic_state
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'rss', 'skipped', 1, 1, 0, ?, 2)`,
					).bind(
						articleId,
						feed.id,
						item.guid,
						item.url,
						item.commentsUrl ?? null,
						item.title,
						item.author,
						item.publishedAt,
						now,
						mutedExcerpt,
						ruleEval.rule?.id ?? null,
					),
				);
				continue;
			}

			stagedNewItems.push({
				articleId,
				feed,
				parsed,
				item,
				isBoosted: ruleEval.action === "boost" ? 1 : 0,
				matchedRuleId: ruleEval.rule?.id ?? null,
				willAutoSummarize,
			});
		}
	}

	// 2. Stage B: Cross-feed batched Layer 1 + Layer 2 deduplication across ALL feeds in this tick
	const survivingNewIds: string[] = [];
	const winningPromotions: Array<{
		newcomerId: string;
		oldCanonicalId: string;
		clusterId: string;
		reason: DedupMatchReason;
		score: number;
	}> = [];
	const canonicalInsertStatements: D1PreparedStatement[] = [];
	const duplicateInsertStatements: D1PreparedStatement[] = [];
	const clusterUpdateStatements: D1PreparedStatement[] = [];

	if (stagedNewItems.length > 0) {
		const incomingForDedup: DedupIncomingItem[] = stagedNewItems.map((s) => ({
			id: s.articleId,
			feedId: s.feed.id,
			guid: s.item.guid,
			url: s.item.url,
			commentsUrl: s.item.commentsUrl ?? null,
			title: s.item.title,
			author: s.item.author,
			publishedAt: s.item.publishedAt,
			fetchedAt: now,
			contentHtml: s.item.contentHtml,
			fulltextStatus: "rss",
			isBoosted: s.isBoosted,
		}));

		const batchDedup = await matchAndClusterBatch(env, incomingForDedup, feedsById, settings ?? undefined);

		// Keep only the highest-scoring newcomer per existing DB canonical (matchAndClusterBatch already sorted DESC)
		const promotedOldCanonicalIds = new Set<string>();
		const winningPromoterIds = new Set<string>();
		for (const promo of batchDedup.pendingPromotions) {
			if (!promotedOldCanonicalIds.has(promo.oldCanonicalId)) {
				promotedOldCanonicalIds.add(promo.oldCanonicalId);
				winningPromoterIds.add(promo.newcomerId);
				winningPromotions.push(promo);
			}
		}

		// Track intra-batch canonical clusters & boosted propagation
		const batchCanonicalCluster = new Map<string, { clusterId: string; boosted: number }>();
		const dbCanonicalUpdates = new Map<string, { clusterId: string; boosted: number }>();

		for (const s of stagedNewItems) {
			const dec = batchDedup.decisions.get(s.articleId);
			if (!dec) continue;
			const isPromotingWinner = dec.promoteNewcomer && winningPromoterIds.has(s.articleId);
			if (isPromotingWinner) continue;

			if (dec.matchedSource === "batch") {
				const prev = batchCanonicalCluster.get(dec.matchedArticleId);
				batchCanonicalCluster.set(dec.matchedArticleId, {
					clusterId: prev?.clusterId || dec.clusterId,
					boosted: Math.max(prev?.boosted ?? 0, s.isBoosted),
				});
			} else if (!promotedOldCanonicalIds.has(dec.matchedArticleId)) {
				const prev = dbCanonicalUpdates.get(dec.matchedArticleId);
				dbCanonicalUpdates.set(dec.matchedArticleId, {
					clusterId: prev?.clusterId || dec.clusterId,
					boosted: Math.max(prev?.boosted ?? 0, s.isBoosted),
				});
			}
		}

		for (const s of stagedNewItems) {
			const fp = batchDedup.fingerprints.get(s.articleId)!;
			const dec = batchDedup.decisions.get(s.articleId);
			const isPromotingWinner = Boolean(dec && dec.promoteNewcomer && winningPromoterIds.has(s.articleId));
			const isFoldedDuplicate = Boolean(dec && !isPromotingWinner);
			const state = feedStates.get(s.feed.id)!;

			// Skip R2 write & linkedom sanitization when exact duplicate lacks meaningfully richer content
			let contentKey: string | null = null;
			let excerpt: string;
			if (isFoldedDuplicate && dec!.skipR2Put) {
				excerpt = createExcerpt(s.item.contentHtml);
			} else {
				const sanitized = await sanitizeHtml(s.item.contentHtml, {
					baseUrl: s.item.url || s.parsed.siteUrl || s.feed.site_url || s.feed.feed_url,
					articleTitle: s.item.title,
				});
				contentKey = `articles/${s.feed.id}/${s.articleId}/content.html`;
				await env.BUCKET.put(contentKey, sanitized, {
					httpMetadata: { contentType: "text/html; charset=utf-8" },
				});
				excerpt = createExcerpt(sanitized);
			}

			const effectiveCommentsUrl = fp.commentsUrl || s.item.commentsUrl || null;

			if (isFoldedDuplicate && dec) {
				// Folded duplicate: ai_status='skipped', semantic_state=2, inherit read state if DB canonical was read
				duplicateInsertStatements.push(
					env.DB.prepare(
						`INSERT OR IGNORE INTO articles (
							id, feed_id, guid, url, title, author, published_at, fetched_at,
							excerpt, content_r2_key, fulltext_status, ai_status,
							is_read, read_at, is_muted, is_boosted, matched_rule_id,
							canonical_url, canonical_url_hash, norm_title_hash, content_hash,
							simhash_hi, simhash_lo, comments_url,
							dedup_cluster_id, canonical_article_id, dedup_state,
							dedup_sibling_count, dedup_match_reason, dedup_score, semantic_state
						) VALUES (
							?, ?, ?, ?, ?, ?, ?, ?,
							?, ?, 'rss', 'skipped',
							COALESCE((SELECT is_read FROM articles WHERE id = ?), 0),
							(SELECT read_at FROM articles WHERE id = ?),
							0, ?, ?,
							?, ?, ?, ?,
							?, ?, ?,
							?, ?, 'duplicate',
							0, ?, ?, 2
						)`,
					).bind(
						s.articleId,
						s.feed.id,
						s.item.guid,
						s.item.url,
						s.item.title,
						s.item.author,
						s.item.publishedAt,
						now,
						excerpt,
						contentKey,
						dec.matchedArticleId,
						dec.matchedArticleId,
						s.isBoosted,
						s.matchedRuleId,
						fp.canonicalUrl,
						fp.canonicalUrlHash,
						fp.normTitleHash,
						fp.contentHash,
						fp.simhashHi,
						fp.simhashLo,
						effectiveCommentsUrl,
						dec.clusterId,
						dec.matchedArticleId,
						dec.reason,
						dec.score,
					),
				);
				state.insertedCount++;
				state.dedupedCount++;
			} else if (isPromotingWinner && dec) {
				// Insert temporarily attached to oldCanonicalId so promoteClusterCanonical atomically swaps & carries state/AI
				canonicalInsertStatements.push(
					env.DB.prepare(
						`INSERT OR IGNORE INTO articles (
							id, feed_id, guid, url, title, author, published_at, fetched_at,
							excerpt, content_r2_key, fulltext_status, ai_status,
							is_muted, is_boosted, matched_rule_id,
							canonical_url, canonical_url_hash, norm_title_hash, content_hash,
							simhash_hi, simhash_lo, comments_url,
							dedup_cluster_id, canonical_article_id, dedup_state,
							dedup_sibling_count, dedup_match_reason, dedup_score, semantic_state
						) VALUES (
							?, ?, ?, ?, ?, ?, ?, ?,
							?, ?, 'rss', ?,
							0, ?, ?,
							?, ?, ?, ?,
							?, ?, ?,
							?, ?, 'duplicate',
							0, ?, ?, 0
						)`,
					).bind(
						s.articleId,
						s.feed.id,
						s.item.guid,
						s.item.url,
						s.item.title,
						s.item.author,
						s.item.publishedAt,
						now,
						excerpt,
						contentKey,
						s.willAutoSummarize ? "pending" : "skipped",
						s.isBoosted,
						s.matchedRuleId,
						fp.canonicalUrl,
						fp.canonicalUrlHash,
						fp.normTitleHash,
						fp.contentHash,
						fp.simhashHi,
						fp.simhashLo,
						effectiveCommentsUrl,
						dec.clusterId,
						dec.matchedArticleId,
						dec.reason,
						dec.score,
					),
				);
				state.insertedCount++;
				survivingNewIds.push(s.articleId);
				state.newArticles.push({ id: s.articleId, title: s.item.title });
				state.workflowArticles.push({ id: s.articleId, isResync: false });
			} else {
				// Standalone or intra-batch canonical winner
				const clusterMeta = batchCanonicalCluster.get(s.articleId);
				canonicalInsertStatements.push(
					env.DB.prepare(
						`INSERT OR IGNORE INTO articles (
							id, feed_id, guid, url, title, author, published_at, fetched_at,
							excerpt, content_r2_key, fulltext_status, ai_status,
							is_muted, is_boosted, matched_rule_id,
							canonical_url, canonical_url_hash, norm_title_hash, content_hash,
							simhash_hi, simhash_lo, comments_url,
							dedup_cluster_id, canonical_article_id, dedup_state,
							dedup_sibling_count, semantic_state
						) VALUES (
							?, ?, ?, ?, ?, ?, ?, ?,
							?, ?, 'rss', ?,
							0, ?, ?,
							?, ?, ?, ?,
							?, ?, ?,
							?, NULL, ?,
							0, 0
						)`,
					).bind(
						s.articleId,
						s.feed.id,
						s.item.guid,
						s.item.url,
						s.item.title,
						s.item.author,
						s.item.publishedAt,
						now,
						excerpt,
						contentKey,
						s.willAutoSummarize ? "pending" : "skipped",
						Math.max(s.isBoosted, clusterMeta?.boosted ?? 0),
						s.matchedRuleId,
						fp.canonicalUrl,
						fp.canonicalUrlHash,
						fp.normTitleHash,
						fp.contentHash,
						fp.simhashHi,
						fp.simhashLo,
						effectiveCommentsUrl,
						clusterMeta?.clusterId ?? null,
						clusterMeta ? "canonical" : "none",
					),
				);
				state.insertedCount++;
				survivingNewIds.push(s.articleId);
				state.newArticles.push({ id: s.articleId, title: s.item.title });
				state.workflowArticles.push({ id: s.articleId, isResync: false });
			}
		}

		// Recompute exact sibling counts for intra-batch canonicals and matched DB canonicals
		for (const [canonId, meta] of batchCanonicalCluster.entries()) {
			clusterUpdateStatements.push(
				env.DB.prepare(
					`UPDATE articles
					 SET dedup_cluster_id = ?,
					     dedup_state = CASE WHEN (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?) > 0 THEN 'canonical' ELSE 'none' END,
					     dedup_sibling_count = (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?),
					     is_boosted = MAX(is_boosted, ?)
					 WHERE id = ?`,
				).bind(meta.clusterId, canonId, canonId, meta.boosted, canonId),
			);
		}
		for (const [dbCanonId, meta] of dbCanonicalUpdates.entries()) {
			clusterUpdateStatements.push(
				env.DB.prepare(
					`UPDATE articles
					 SET dedup_cluster_id = COALESCE(dedup_cluster_id, ?),
					     dedup_state = CASE WHEN (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?) > 0 THEN 'canonical' ELSE dedup_state END,
					     dedup_sibling_count = (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?),
					     is_boosted = MAX(is_boosted, ?)
					 WHERE id = ? AND canonical_article_id IS NULL`,
				).bind(meta.clusterId, dbCanonId, dbCanonId, meta.boosted, dbCanonId),
			);
		}
	}

	// Build feed metadata updates for all parsed feeds
	for (const state of feedStates.values()) {
		const { feed, parsed, etag, lastModified } = state;
		const nextIntervalMin = computeNextFetchIntervalMin({
			baseIntervalMin: feed.fetch_interval_min,
			lastFetchedAt: feed.last_fetched_at,
			nextFetchAt: feed.next_fetch_at,
			errorCount: feed.error_count,
			nowSec: now,
			hasChanges: state.insertedCount > 0 || state.updatedCount > 0,
			isManual,
		});
		const nextFetchAt = now + nextIntervalMin * 60;

		feedUpdateStatements.push(
			env.DB.prepare(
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
			).bind(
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
			),
		);

		resultsByFeedId.set(feed.id, {
			feedId: feed.id,
			status: "updated",
			insertedCount: state.insertedCount,
			updatedCount: state.updatedCount,
			dedupedCount: state.dedupedCount,
		});
	}

	// Execute all Stage B D1 mutations in strict FK-safe order (chunked <= 90 statements per DB.batch)
	await executeBatchChunked(env.DB, [
		...overwriteStatements,
		...mutedStatements,
		...canonicalInsertStatements,
		...duplicateInsertStatements,
		...clusterUpdateStatements,
		...feedUpdateStatements,
	]);

	if (ruleHitCounts.size > 0) {
		await incrementRuleMatchCounts(env, ruleHitCounts).catch(() => {});
	}

	// Execute late-arriving canonical promotions cleanly via promoteClusterCanonical
	const promotedWithCopiedAi = new Set<string>();
	for (const promo of winningPromotions) {
		try {
			const res = await promoteClusterCanonical(env, promo.newcomerId, {
				force: true,
				reason: promo.reason,
				score: promo.score,
			});
			if (res.promoted && res.copiedAiSummary) {
				promotedWithCopiedAi.add(promo.newcomerId);
			}
		} catch (promoErr) {
			console.error(
				JSON.stringify({
					message: "canonical promotion failed during batch ingest",
					newcomerId: promo.newcomerId,
					oldCanonicalId: promo.oldCanonicalId,
					error: promoErr instanceof Error ? promoErr.message : String(promoErr),
				}),
			);
		}
	}

	// 3. Stage B.5: Optional Semantic Barrier (Workers AI bge-m3 + Vectorize + optional LLM tie-breaker)
	//    Runs BEFORE Stage C Workflow enqueue so semantic duplicates never burn Workflow/LLM budget!
	if (
		options.runSemanticBarrier !== false &&
		survivingNewIds.length > 0 &&
		settings &&
		settings.dedup_enabled !== "false" &&
		settings.dedup_semantic_enabled !== "false"
	) {
		const maxVectorizeQueries = options.maxVectorizeQueries ?? Math.max(0, 15 - networkFetchCount);
		if (maxVectorizeQueries > 0) {
			try {
				await runSemanticDedupBatch(env, {
					candidateIds: survivingNewIds,
					maxVectorizeQueries,
					settings,
				});
			} catch (semErr) {
				console.error(
					JSON.stringify({
						message: "stage B.5 semantic dedup barrier failed",
						error: semErr instanceof Error ? semErr.message : String(semErr),
					}),
				);
			}
		}
	}

	// 4. Stage C: Verify surviving canonicals (after Stage B promotions & Stage B.5 semantic folding)
	//    and enqueue Workflows + batch title translations ONLY for canonicals!
	const allCandidateIds = Array.from(
		new Set(
			Array.from(feedStates.values()).flatMap((st) => [
				...st.workflowArticles.map((a) => a.id),
				...st.newArticles.map((a) => a.id),
			]),
		),
	);

	const canonicalStatusById = new Map<string, { canonical_article_id: string | null; ai_status: string }>();
	for (const chunk of chunkList(allCandidateIds, MAX_D1_IN_PARAMS)) {
		const placeholders = chunk.map(() => "?").join(",");
		const { results: statusRows } = await env.DB.prepare(
			`SELECT id, canonical_article_id, ai_status FROM articles WHERE id IN (${placeholders})`,
		)
			.bind(...chunk)
			.all<{ id: string; canonical_article_id: string | null; ai_status: string }>();
		for (const row of statusRows) {
			canonicalStatusById.set(row.id, {
				canonical_article_id: row.canonical_article_id,
				ai_status: row.ai_status,
			});
		}
	}

	for (const state of feedStates.values()) {
		const { feed } = state;

		if (state.needsWorkflow && state.workflowArticles.length > 0) {
			const survivingWorkflow = state.workflowArticles.filter((art) => {
				const st = canonicalStatusById.get(art.id);
				if (!st || st.canonical_article_id !== null) return false;
				// If promotion already reused a full AI summary and no fulltext/auto-translate is needed, skip Workflow
				if (promotedWithCopiedAi.has(art.id) && !state.willRunFulltext && feed.auto_translate !== 1) {
					return false;
				}
				return true;
			});

			for (const art of survivingWorkflow.slice(0, 15)) {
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

		// For fast-news feeds without per-article AI summaries, pack up to 20 surviving canonical foreign titles
		if (!state.willAutoSummarize && state.newArticles.length > 0 && settings?.batch_title_translate === "true") {
			const survivingTitles = state.newArticles.filter((art) => {
				const st = canonicalStatusById.get(art.id);
				return st && st.canonical_article_id === null;
			});
			if (survivingTitles.length > 0) {
				try {
					await batchTranslateArticleTitles(env, survivingTitles.slice(0, 20));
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
		}
	}

	return outcomes.map(
		(o) =>
			resultsByFeedId.get(o.feed.id) || {
				feedId: o.feed.id,
				status: "not_modified",
				insertedCount: 0,
				updatedCount: 0,
				dedupedCount: 0,
			},
	);
}

export async function refreshFeedsBatch(
	env: Env,
	feeds: Feed[],
	options: RefreshFeedOptions = {},
): Promise<RefreshFeedResult[]> {
	if (feeds.length === 0) return [];
	const now = Math.floor(Date.now() / 1000);

	// Stage A: Parallel network fetch & XML/JSON parse across all feeds (no D1 writes yet)
	const settled = await Promise.allSettled(feeds.map((feed) => fetchAndParseFeed(feed, options, now)));
	const outcomes: StageAFetchOutcome[] = settled.map((item, idx) => {
		if (item.status === "fulfilled") return item.value;
		const feed = feeds[idx];
		const errorMsg = item.reason instanceof Error ? item.reason.message : String(item.reason);
		const nextErrors = (feed.error_count || 0) + 1;
		const backoffMinutes = computeErrorBackoffMin(nextErrors, feed.fetch_interval_min);
		return {
			kind: "error",
			feed,
			errorMsg,
			nextErrors,
			nextFetchAt: now + backoffMinutes * 60,
			persistError: true,
		};
	});

	// Stage B (cross-feed batched dedup + D1 batch insert) -> Stage B.5 (semantic) -> Stage C (Workflows)
	return processFetchedFeedsBatch(env, outcomes, options, now);
}

export async function refreshFeed(
	env: Env,
	feed: Feed,
	options: RefreshFeedOptions = {},
): Promise<RefreshFeedResult> {
	const [result] = await refreshFeedsBatch(env, [feed], options);
	return result;
}

export async function refreshDueFeeds(
	env: Env,
	batchLimit = 12,
	options: RefreshFeedOptions = {},
): Promise<RefreshFeedResult[]> {
	const now = Math.floor(Date.now() / 1000);
	const { results } = await env.DB.prepare(
		`SELECT * FROM feeds
		 WHERE type = 'rss' AND is_paused = 0 AND next_fetch_at <= ?
		 ORDER BY next_fetch_at ASC
		 LIMIT ?`,
	)
		.bind(now, batchLimit)
		.all<Feed>();

	return refreshFeedsBatch(env, results, options);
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
