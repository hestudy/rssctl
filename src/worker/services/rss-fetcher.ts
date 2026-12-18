import { XMLParser } from "fast-xml-parser";
import { escapeHtmlText, isPlaceholderImageSrc } from "../../shared/article-dom";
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
import { countEffectiveWords, createExcerpt, decodeHtmlEntities, htmlToPlainText, sanitizeHtml } from "./sanitizer";
import { getAppSettings } from "./settings";

export interface ParsedFeedItem {
	guid: string;
	title: string;
	url: string | null;
	commentsUrl?: string | null;
	author: string | null;
	publishedAt: number;
	contentHtml: string;
	leadImageUrl?: string | null;
	enclosureUrl?: string | null;
	enclosureType?: string | null;
	enclosureDuration?: number | null;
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
const AUDIO_URL_EXT_RE = /\.(?:mp3|m4a|ogg|opus|wav|aac)(?:[?#]|$)/i;
const TRACKER_COVER_RE =
	/(?:open\.substack\.com\/o\/|list-manage\.com\/track\/open|mandrillapp\.com\/track\/open|sendgrid\.net\/wf\/open|mailgun\.[^/]+\/(?:o|track|open)\/|beehiiv\.com\/.*\/open(?:\/|\?|$)|pixel\.(?:wp|quantserve|facebook|twitter)\.|\/track\/open(?:\/|\?|$)|1x1\.(?:gif|png|webp)(?:\?|$)|spacer\.(?:gif|png|webp)(?:\?|$))/i;
const GENERIC_IMAGE_STEMS = new Set([
	"image",
	"images",
	"photo",
	"photos",
	"cover",
	"banner",
	"header",
	"thumb",
	"thumbnail",
	"avatar",
	"logo",
	"default",
	"index",
	"picture",
	"featured",
	"placeholder",
	"unnamed",
]);

function parseCharsetFromContentType(contentType: string | null | undefined): string | null {
	if (!contentType) return null;
	const match = /charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;,]+))/i.exec(contentType);
	const raw = (match?.[1] || match?.[2] || match?.[3] || "").trim();
	return raw || null;
}

function sniffBomCharset(bytes: Uint8Array): string | null {
	if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
		return "utf-8";
	}
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
		return "utf-16le";
	}
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
		return "utf-16be";
	}
	return null;
}

function sniffXmlEncoding(bytes: Uint8Array): string | null {
	if (bytes.length === 0) return null;
	const headLen = Math.min(bytes.length, 512);
	let ascii = "";
	for (let i = 0; i < headLen; i++) {
		ascii += String.fromCharCode(bytes[i]);
	}
	const declMatch = /<\?xml\b[^>]*\bencoding\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(ascii);
	const enc = (declMatch?.[1] || declMatch?.[2] || "").trim();
	return enc || null;
}

/**
 * Decodes an RSS/Atom/JSON Feed HTTP response body with BOM, Content-Type charset,
 * and `<?xml encoding="..."?>` sniffing (supporting GBK/GB2312/GB18030/ISO-8859-1/etc.),
 * falling back cleanly to UTF-8.
 */
export function decodeFeedResponse(buffer: ArrayBuffer, contentType?: string | null): string {
	const bytes = new Uint8Array(buffer);
	if (bytes.length === 0) return "";

	const candidates = [
		sniffBomCharset(bytes),
		parseCharsetFromContentType(contentType),
		sniffXmlEncoding(bytes),
		"utf-8",
	];

	const tried = new Set<string>();
	for (const candidate of candidates) {
		if (!candidate) continue;
		const key = candidate.toLowerCase();
		if (tried.has(key)) continue;
		tried.add(key);
		try {
			return new TextDecoder(candidate, { fatal: false, ignoreBOM: false }).decode(bytes);
		} catch {
			// Unsupported label; try next candidate
		}
	}

	return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes);
}

function decodeFeedFieldText(raw: string): string {
	if (!raw) return "";
	return decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
}

function plainTextToHtmlParagraphs(raw: string): string {
	const normalized = raw.replace(/\r\n?/g, "\n").trim();
	if (!normalized) return "";
	return normalized
		.split(/\n{2,}/)
		.map((para) => para.trim())
		.filter(Boolean)
		.map((para) => `<p>${escapeHtmlText(para).replace(/\n/g, "<br>")}</p>`)
		.join("\n");
}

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
		const isCdataNode = typeof obj["#cdata"] === "string";
		const raw = isCdataNode
			? (obj["#cdata"] as string)
			: typeof obj["#text"] === "string"
				? (obj["#text"] as string)
				: "";
		if (!raw) return "";
		const trimmed = raw.trim();
		const unwrapped = unwrapCdata(trimmed);
		const wasCdata = isCdataNode || unwrapped !== trimmed;
		if (contentType === "text" || contentType === "text/plain") {
			const plain = wasCdata ? unwrapped : decodeHtmlEntities(unwrapped);
			return plainTextToHtmlParagraphs(plain);
		}
		if (wasCdata) {
			return unwrapped;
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

function isAudioMediaDescriptor(type: string | null | undefined, medium: string | null | undefined, url: string): boolean {
	const t = (type || "").toLowerCase().trim();
	const m = (medium || "").toLowerCase().trim();
	if (t.startsWith("audio/")) return true;
	if (m === "audio") return true;
	if (
		(!t || t === "application/octet-stream" || t === "binary/octet-stream") &&
		(!m || m === "audio") &&
		AUDIO_URL_EXT_RE.test(url)
	) {
		return true;
	}
	if (!t.startsWith("image/") && !t.startsWith("video/") && !t.startsWith("text/") && AUDIO_URL_EXT_RE.test(url)) {
		return true;
	}
	return false;
}

function inferAudioMimeType(type: string | null | undefined, url: string): string | null {
	const t = (type || "").toLowerCase().split(";")[0].trim();
	if (t.startsWith("audio/")) return t;
	const lower = url.toLowerCase();
	if (/\.mp3(?:[?#]|$)/.test(lower)) return "audio/mpeg";
	if (/\.m4a(?:[?#]|$)/.test(lower)) return "audio/mp4";
	if (/\.ogg(?:[?#]|$)/.test(lower)) return "audio/ogg";
	if (/\.opus(?:[?#]|$)/.test(lower)) return "audio/opus";
	if (/\.wav(?:[?#]|$)/.test(lower)) return "audio/wav";
	if (/\.aac(?:[?#]|$)/.test(lower)) return "audio/aac";
	return null;
}

export function parseItunesDuration(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
	}
	const str = extractText(raw).trim();
	if (!str) return null;

	// Pure numeric seconds (e.g. "3600" or "1234.5")
	if (/^\d+(?:\.\d+)?$/.test(str)) {
		const secs = Number(str);
		return Number.isFinite(secs) && secs > 0 ? Math.round(secs) : null;
	}

	// HH:MM:SS or MM:SS (allowing optional decimal seconds)
	const parts = str.split(":").map((p) => p.trim());
	if (parts.length === 2 || parts.length === 3) {
		const nums = parts.map((p) => (/^\d+(?:\.\d+)?$/.test(p) ? Number(p) : Number.NaN));
		if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
		const total =
			nums.length === 3 ? nums[0] * 3600 + nums[1] * 60 + nums[2] : nums[0] * 60 + nums[1];
		return Number.isFinite(total) && total > 0 ? Math.round(total) : null;
	}

	return null;
}

interface ExtractedAudioEnclosure {
	url: string;
	type: string | null;
	duration: number | null;
}

function extractAudioEnclosureFromNode(node: Record<string, unknown>, baseUrl: string): ExtractedAudioEnclosure | null {
	const itemDuration = parseItunesDuration(node["itunes:duration"]);

	// 1. RSS <enclosure url="..." type="audio/..." />
	for (const enc of toArray(node.enclosure)) {
		if (!enc || typeof enc !== "object") continue;
		const obj = enc as Record<string, unknown>;
		const rawUrl = typeof obj["@_url"] === "string" ? obj["@_url"].trim() : "";
		const rawType = typeof obj["@_type"] === "string" ? obj["@_type"].trim() : undefined;
		if (rawUrl && isAudioMediaDescriptor(rawType, undefined, rawUrl)) {
			const resolved = resolveFeedUrl(rawUrl, baseUrl);
			if (resolved) {
				return {
					url: resolved,
					type: inferAudioMimeType(rawType, resolved),
					duration: itemDuration,
				};
			}
		}
	}

	// 2. Atom <link rel="enclosure" type="audio/..." href="..." />
	for (const link of toArray(node.link)) {
		if (!link || typeof link !== "object") continue;
		const obj = link as Record<string, unknown>;
		const rel = String(obj["@_rel"] || "").toLowerCase().trim();
		const rawHref = typeof obj["@_href"] === "string" ? obj["@_href"].trim() : "";
		const rawType = typeof obj["@_type"] === "string" ? obj["@_type"].trim() : undefined;
		if (rel === "enclosure" && rawHref && isAudioMediaDescriptor(rawType, undefined, rawHref)) {
			const resolved = resolveFeedUrl(rawHref, baseUrl);
			if (resolved) {
				return {
					url: resolved,
					type: inferAudioMimeType(rawType, resolved),
					duration: itemDuration,
				};
			}
		}
	}

	// 3. <media:content> and <media:group>/<media:content>
	const mediaContents = [...toArray(node["media:content"])];
	for (const grp of toArray(node["media:group"])) {
		if (!grp || typeof grp !== "object") continue;
		mediaContents.push(...toArray((grp as Record<string, unknown>)["media:content"]));
	}
	for (const mc of mediaContents) {
		if (!mc || typeof mc !== "object") continue;
		const obj = mc as Record<string, unknown>;
		const rawUrl = typeof obj["@_url"] === "string" ? obj["@_url"].trim() : "";
		const rawType = typeof obj["@_type"] === "string" ? obj["@_type"].trim() : undefined;
		const rawMedium = typeof obj["@_medium"] === "string" ? obj["@_medium"].trim() : undefined;
		if (rawUrl && isAudioMediaDescriptor(rawType, rawMedium, rawUrl)) {
			const resolved = resolveFeedUrl(rawUrl, baseUrl);
			if (resolved) {
				return {
					url: resolved,
					type: inferAudioMimeType(rawType, resolved),
					duration: itemDuration ?? parseItunesDuration(obj["@_duration"]),
				};
			}
		}
	}

	return null;
}

function parseMediaDimension(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
	}
	if (typeof raw !== "string") return null;
	const match = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(raw.trim());
	if (!match) return null;
	const n = Number(match[1]);
	return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function rankMediaCandidates(
	candidates: Array<{ url: string; width: number | null; order: number }>,
): string[] {
	// Skip tiny <200px thumbnails when explicit width is provided, and prefer largest width >= 200px
	const filtered = candidates.filter((c) => c.width === null || c.width >= 200);
	filtered.sort((a, b) => {
		if (a.width !== null && b.width !== null) {
			if (b.width !== a.width) return b.width - a.width;
			return a.order - b.order;
		}
		if (a.width !== null) return -1;
		if (b.width !== null) return 1;
		return a.order - b.order;
	});
	return filtered.map((c) => c.url);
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

	// 3. <media:content> and <media:group> (select best width >= 200px, skip tiny <200px thumbnails)
	const mediaContents = [...toArray(node["media:content"])];
	const mediaThumbnails = [...toArray(node["media:thumbnail"])];
	for (const grp of toArray(node["media:group"])) {
		if (!grp || typeof grp !== "object") continue;
		const g = grp as Record<string, unknown>;
		mediaContents.push(...toArray(g["media:content"]));
		mediaThumbnails.push(...toArray(g["media:thumbnail"]));
	}

	const mediaContentCandidates: Array<{ url: string; width: number | null; order: number }> = [];
	for (let i = 0; i < mediaContents.length; i++) {
		const mc = mediaContents[i];
		if (!mc || typeof mc !== "object") continue;
		const obj = mc as Record<string, unknown>;
		const url = typeof obj["@_url"] === "string" ? obj["@_url"].trim() : "";
		if (url && isImageMediaDescriptor(obj["@_type"] as string | undefined, obj["@_medium"] as string | undefined, url)) {
			const resolved = resolveFeedUrl(url, baseUrl);
			if (resolved) {
				mediaContentCandidates.push({
					url: resolved,
					width: parseMediaDimension(obj["@_width"]),
					order: i,
				});
			}
		}
	}
	for (const rankedUrl of rankMediaCandidates(mediaContentCandidates)) {
		push(primary, rankedUrl);
	}

	const mediaThumbnailCandidates: Array<{ url: string; width: number | null; order: number }> = [];
	for (let i = 0; i < mediaThumbnails.length; i++) {
		const mt = mediaThumbnails[i];
		if (!mt || typeof mt !== "object") continue;
		const obj = mt as Record<string, unknown>;
		const url = typeof obj["@_url"] === "string" ? obj["@_url"].trim() : "";
		if (url) {
			const resolved = resolveFeedUrl(url, baseUrl);
			if (resolved) {
				mediaThumbnailCandidates.push({
					url: resolved,
					width: parseMediaDimension(obj["@_width"]),
					order: i,
				});
			}
		}
	}
	for (const rankedThumbUrl of rankMediaCandidates(mediaThumbnailCandidates)) {
		push(secondary, rankedThumbUrl);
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

interface ImageDedupKey {
	hostPath: string;
	normPath: string;
	stem: string | null;
}

function unwrapImageTransformUrl(raw: string): string {
	let current = decodeHtmlEntities(raw).trim();
	if (current.startsWith("//")) current = `https:${current}`;
	// Substack CDN: https://substackcdn.com/image/fetch/w_1200,c_limit/.../https%3A%2F%2F...
	const substackMatch = /\/image\/fetch\/[^/]+\/(https?(?:%3A|:)(?:%2F|\/){2}.+)$/i.exec(current);
	if (substackMatch?.[1]) {
		try {
			return decodeURIComponent(substackMatch[1]);
		} catch {
			// ignore
		}
	}
	// Cloudflare Image Resizing: /cdn-cgi/image/.../https://...
	const cfMatch = /\/cdn-cgi\/image\/[^/]+\/(https?:\/\/.+)$/i.exec(current);
	if (cfMatch?.[1]) {
		return cfMatch[1];
	}
	return current;
}

function extractImageDedupKey(rawUrl: string): ImageDedupKey | null {
	const unwrapped = unwrapImageTransformUrl(rawUrl);
	if (!unwrapped || /^data:/i.test(unwrapped)) return null;
	let parsed: URL;
	try {
		parsed = new URL(unwrapped);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

	const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
	let pathname = parsed.pathname;
	try {
		pathname = decodeURIComponent(pathname);
	} catch {
		// keep raw pathname
	}
	pathname = pathname.toLowerCase();
	// Strip Aliyun/36Kr/Qiniu !style suffix (e.g. photo.jpg!heading)
	pathname = pathname.replace(/![a-z0-9_.-]+$/i, "");
	// Strip WordPress Photon /i0.wp.com/<origin-host>/... prefix
	if (/^i[0-3]\.wp\.com$/i.test(host)) {
		pathname = pathname.replace(/^\/[^/]+\.[^/]+(?=\/)/, "");
	}
	// Strip Ghost /size/w\d+/ path segment
	pathname = pathname.replace(/\/size\/w\d+\//g, "/");
	// Strip Medium /max/\d+/ or /fit/c/\d+/\d+/ or /resize:fit:\d+/
	pathname = pathname.replace(/\/(?:max\/\d+|fit\/c\/\d+\/\d+|resize:[^/]+)\//g, "/");
	// Strip WordPress/CMS dimension suffixes (-1200x630.jpg or _800x600.webp) and -scaled
	pathname = pathname.replace(/(?:[-_]\d{2,4}x\d{2,4}|-scaled)(\.[a-z0-9]{2,5})$/i, "$1");
	// Normalize duplicate slashes
	pathname = pathname.replace(/\/{2,}/g, "/");

	const lastSeg = pathname.split("/").filter(Boolean).pop() || "";
	const rawStem = lastSeg.replace(/\.[a-z0-9]{2,5}$/i, "");
	const stem =
		rawStem.length >= 6 && !GENERIC_IMAGE_STEMS.has(rawStem) && !/^\d+$/.test(rawStem) ? rawStem : null;

	return {
		hostPath: `${host}${pathname}`,
		normPath: pathname,
		stem,
	};
}

function extractImageUrlsFromHtmlForDedup(html: string): string[] {
	const urls: string[] = [];
	const tagRe = /<(?:img|source)\b[^>]*>/gi;
	for (const match of html.matchAll(tagRe)) {
		const tag = match[0];
		for (const attrRe of [
			/\b(?:src|data-src|data-original|data-lazy-src|data-original-src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
		]) {
			for (const attrMatch of tag.matchAll(attrRe)) {
				const val = (attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? "").trim();
				if (val) urls.push(val);
			}
		}
		const srcsetMatch = /\b(?:srcset|data-srcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
		const srcsetVal = srcsetMatch?.[1] ?? srcsetMatch?.[2] ?? "";
		if (srcsetVal) {
			for (const urlMatch of srcsetVal.matchAll(/https?:\/\/[^\s"']+|\/\/[^\s"']+/gi)) {
				urls.push(urlMatch[0].replace(/,+$/, ""));
			}
		}
	}
	return urls;
}

export function contentContainsImageUrl(contentHtml: string, imageUrl: string): boolean {
	if (!contentHtml || !imageUrl) return false;
	if (contentHtml.includes(imageUrl)) return true;
	const escaped = escapeHtmlText(imageUrl);
	if (contentHtml.includes(escaped)) return true;
	// Also compare protocol-agnostic form (http:// vs https://)
	const noProto = imageUrl.replace(/^https?:\/\//i, "//");
	if (contentHtml.includes(noProto) || contentHtml.includes(escapeHtmlText(noProto))) return true;

	// Normalized pathname / filename-stem comparison (ignores resize query params, WP -WxH, Ghost/Medium/Substack/36Kr CDN variants)
	const targetKey = extractImageDedupKey(imageUrl);
	if (!targetKey) return false;

	const bodyUrls = extractImageUrlsFromHtmlForDedup(contentHtml);
	for (const candidate of bodyUrls) {
		const candKey = extractImageDedupKey(candidate);
		if (!candKey) continue;
		if (candKey.hostPath === targetKey.hostPath) return true;
		if (targetKey.normPath.length > 8 && candKey.normPath === targetKey.normPath) return true;
		if (
			targetKey.normPath.length >= 12 &&
			candKey.normPath.length >= 12 &&
			(candKey.normPath.endsWith(targetKey.normPath) || targetKey.normPath.endsWith(candKey.normPath))
		) {
			return true;
		}
		if (targetKey.stem && candKey.stem && targetKey.stem === candKey.stem) return true;
	}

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

export interface ArticleDisplayMetadata {
	wordCount: number;
	readingTimeMin: number | null;
	coverImageUrl: string | null;
}

function extractCoverImageFromSanitizedHtml(html: string, baseUrl?: string | null): string | null {
	if (!html) return null;
	const imgRe = /<img\b[^>]*>/gi;
	for (const match of html.matchAll(imgRe)) {
		const tag = match[0];
		if (/\bdata-inline\s*=\s*(?:"true"|'true'|true)/i.test(tag)) continue;

		const widthMatch = /\bwidth\s*=\s*(?:"(\d+)"|'(\d+)'|(\d+))/i.exec(tag);
		const heightMatch = /\bheight\s*=\s*(?:"(\d+)"|'(\d+)'|(\d+))/i.exec(tag);
		const w = widthMatch ? Number(widthMatch[1] ?? widthMatch[2] ?? widthMatch[3]) : null;
		const h = heightMatch ? Number(heightMatch[1] ?? heightMatch[2] ?? heightMatch[3]) : null;
		if ((w !== null && w <= 48) || (h !== null && h <= 48)) continue;

		const origMatch = /\bdata-original-src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
		const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
		let raw = (origMatch?.[1] ?? origMatch?.[2] ?? origMatch?.[3] ?? srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "").trim();
		if (!raw) continue;
		raw = decodeHtmlEntities(raw).trim();
		if (raw.startsWith("/api/image-proxy?")) {
			try {
				const parsed = new URL(raw, "https://proxy.local");
				raw = parsed.searchParams.get("url")?.trim() || "";
			} catch {
				raw = "";
			}
		}
		if (!raw || /^data:/i.test(raw) || raw.startsWith("/api/cid-image")) continue;
		if (isPlaceholderImageSrc(raw) || TRACKER_COVER_RE.test(raw)) continue;

		const resolved = baseUrl ? resolveFeedUrl(raw, baseUrl) : isSafeHttpUrl(raw) ? raw : null;
		if (resolved && !TRACKER_COVER_RE.test(resolved)) {
			return resolved;
		}
	}
	return null;
}

/**
 * Computes reader display metadata (`wordCount`, `readingTimeMin`, `coverImageUrl`)
 * from sanitized article HTML. Strips `<pre>` code blocks before counting reading words.
 */
export function computeArticleDisplayMetadata(
	sanitizedHtml: string,
	options?: { leadImageUrl?: string | null; baseUrl?: string | null },
): ArticleDisplayMetadata {
	const htmlWithoutCode = sanitizedHtml.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, " ");
	const wordCount = countEffectiveWords(htmlWithoutCode);
	const readingTimeMin = wordCount > 0 ? Math.max(1, Math.ceil(wordCount / 260)) : null;

	let coverImageUrl: string | null = null;
	if (options?.leadImageUrl) {
		const trimmed = decodeHtmlEntities(options.leadImageUrl).trim();
		if (trimmed && !isPlaceholderImageSrc(trimmed) && !TRACKER_COVER_RE.test(trimmed)) {
			coverImageUrl = options.baseUrl
				? resolveFeedUrl(trimmed, options.baseUrl)
				: isSafeHttpUrl(trimmed)
					? trimmed
					: null;
		}
	}
	if (!coverImageUrl) {
		coverImageUrl = extractCoverImageFromSanitizedHtml(sanitizedHtml, options?.baseUrl);
	}

	return {
		wordCount,
		readingTimeMin,
		coverImageUrl,
	};
}

const displayMetadataColumnCache = new WeakMap<D1Database, boolean>();

async function hasDisplayMetadataColumns(db: D1Database): Promise<boolean> {
	if (displayMetadataColumnCache.get(db) === true) return true;
	try {
		const { results } = await db.prepare("PRAGMA table_info(articles)").all<{ name: string }>();
		const cols = new Set(results.map((r) => r.name));
		const hasAll =
			cols.has("word_count") &&
			cols.has("reading_time_min") &&
			cols.has("cover_image_url") &&
			cols.has("enclosure_url") &&
			cols.has("enclosure_type") &&
			cols.has("enclosure_duration");
		if (hasAll) {
			displayMetadataColumnCache.set(db, true);
		}
		return hasAll;
	} catch {
		return false;
	}
}

/**
 * Updates `word_count`, `reading_time_min`, `cover_image_url` (when missing), and
 * backfills `author` from Readability `byline` (when missing) after fulltext extraction.
 */
export async function syncArticleMetadataAfterFulltext(
	env: Env,
	articleId: string,
	options?: { byline?: string | null },
): Promise<void> {
	const hasMetaCols = await hasDisplayMetadataColumns(env.DB);
	const cleanByline = options?.byline ? decodeFeedFieldText(options.byline) : null;
	if (!hasMetaCols) {
		if (cleanByline) {
			await env.DB.prepare(
				`UPDATE articles SET
					author = CASE WHEN author IS NULL OR TRIM(author) = '' THEN ? ELSE author END
				 WHERE id = ?`,
			)
				.bind(cleanByline, articleId)
				.run();
		}
		return;
	}

	const row = await env.DB.prepare(
		"SELECT content_r2_key, url, author, cover_image_url FROM articles WHERE id = ?",
	)
		.bind(articleId)
		.first<{
			content_r2_key: string | null;
			url: string | null;
			author: string | null;
			cover_image_url: string | null;
		}>();
	if (!row?.content_r2_key) return;

	const obj = await env.BUCKET.get(row.content_r2_key);
	if (!obj) return;
	const html = await obj.text();
	const meta = computeArticleDisplayMetadata(html, { baseUrl: row.url });

	await env.DB.prepare(
		`UPDATE articles SET
			word_count = ?,
			reading_time_min = ?,
			cover_image_url = COALESCE(cover_image_url, ?),
			author = CASE WHEN author IS NULL OR TRIM(author) = '' THEN COALESCE(?, author) ELSE author END
		 WHERE id = ?`,
	)
		.bind(meta.wordCount, meta.readingTimeMin, meta.coverImageUrl, cleanByline || null, articleId)
		.run();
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
				attachments?: Array<{ url?: string; mime_type?: string; title?: string; duration_in_seconds?: number }>;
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
				(item.content_text
					? plainTextToHtmlParagraphs(item.content_text)
					: item.summary
						? plainTextToHtmlParagraphs(item.summary)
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
			let audioEnclosure: ExtractedAudioEnclosure | null = null;
			for (const att of item.attachments || []) {
				if (!att.url || !isAudioMediaDescriptor(att.mime_type, undefined, att.url)) continue;
				const resolved = resolveFeedUrl(att.url, itemBase);
				if (resolved) {
					audioEnclosure = {
						url: resolved,
						type: inferAudioMimeType(att.mime_type, resolved),
						duration: parseItunesDuration(att.duration_in_seconds),
					};
					break;
				}
			}
			const contentHtml = prependLeadImageIfMissing(rawContentHtml, mediaUrls, title);
			const author = item.authors?.[0]?.name?.trim() || item.author?.name?.trim() || null;
			const commentsUrl = extractCommentsUrl({ url, contentHtml });
			return {
				guid,
				title,
				url,
				commentsUrl,
				author,
				publishedAt: parseDateToUnix(item.date_published || item.date_modified),
				contentHtml,
				leadImageUrl: mediaUrls[0] ?? null,
				enclosureUrl: audioEnclosure?.url ?? null,
				enclosureType: audioEnclosure?.type ?? null,
				enclosureDuration: audioEnclosure?.duration ?? null,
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
			const title = decodeFeedFieldText(extractText(e.title)) || "Untitled";
			const authorObj = e.author as Record<string, unknown> | undefined;
			const rawAuthor = authorObj ? extractText(authorObj.name) || extractText(authorObj) : "";
			const author = rawAuthor ? decodeFeedFieldText(rawAuthor) : null;
			const rawContentHtml = extractAtomBody(e.content) || extractAtomBody(e.summary) || "";
			const itemBase = url || docBase;
			const mediaUrls = extractMediaImagesFromNode(e, itemBase);
			const audioEnclosure = extractAudioEnclosureFromNode(e, itemBase);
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
				leadImageUrl: mediaUrls[0] ?? null,
				enclosureUrl: audioEnclosure?.url ?? null,
				enclosureType: audioEnclosure?.type ?? null,
				enclosureDuration: audioEnclosure?.duration ?? null,
			};
		});

		const iconUrl =
			resolveFeedUrl(extractText(feed.icon), docBase) ||
			resolveFeedUrl(extractText(feed.logo), docBase) ||
			buildFaviconUrl(siteUrl, feedUrl);

		return {
			title: decodeFeedFieldText(extractText(feed.title)) || feedUrl,
			siteUrl,
			description: decodeFeedFieldText(extractText(feed.subtitle)) || null,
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
			const title = decodeFeedFieldText(extractText(item.title)) || "Untitled";
			const rawContentHtml =
				extractText(item["content:encoded"]) ||
				extractText(item.content) ||
				extractText(item.description) ||
				extractText(item.summary) ||
				"";
			const itemBase = url || docBase;
			const mediaUrls = extractMediaImagesFromNode(item, itemBase);
			const audioEnclosure = extractAudioEnclosureFromNode(item, itemBase);
			const contentHtml = prependLeadImageIfMissing(rawContentHtml, mediaUrls, title);
			const rawAuthor =
				extractText(item["dc:creator"]) || extractText(item.author) || extractText(item.creator) || "";
			const author = rawAuthor ? decodeFeedFieldText(rawAuthor) : null;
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
				leadImageUrl: mediaUrls[0] ?? null,
				enclosureUrl: audioEnclosure?.url ?? null,
				enclosureType: audioEnclosure?.type ?? null,
				enclosureDuration: audioEnclosure?.duration ?? null,
			};
		});

		const imageObj = channel.image as Record<string, unknown> | undefined;
		const iconUrl =
			resolveFeedUrl(imageObj ? extractText(imageObj.url) : "", docBase) ||
			buildFaviconUrl(siteUrl, feedUrl);

		return {
			title: decodeFeedFieldText(extractText(channel.title)) || feedUrl,
			siteUrl,
			description: decodeFeedFieldText(extractText(channel.description)) || null,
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

		const bodyText = decodeFeedResponse(await res.arrayBuffer(), res.headers.get("content-type"));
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
	let hasMetaCols = false;
	if (hasAnyItems) {
		[settings, activeRules, hasMetaCols] = await Promise.all([
			getAppSettings(env),
			loadActiveFilterRules(env),
			hasDisplayMetadataColumns(env.DB),
		]);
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

				const itemBaseUrl = item.url || parsed.siteUrl || feed.site_url || feed.feed_url;
				const sanitized = await sanitizeHtml(item.contentHtml, {
					baseUrl: itemBaseUrl,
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
				const displayMeta = computeArticleDisplayMetadata(sanitized, {
					leadImageUrl: item.leadImageUrl,
					baseUrl: itemBaseUrl,
				});
				if (hasMetaCols) {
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
								ai_meta_json = NULL,
								ai_score = NULL,
								ai_score_100 = NULL,
								ai_content_type = NULL,
								ai_error = NULL,
								ai_status = ?,
								word_count = ?,
								reading_time_min = ?,
								cover_image_url = ?,
								enclosure_url = COALESCE(?, enclosure_url),
								enclosure_type = COALESCE(?, enclosure_type),
								enclosure_duration = COALESCE(?, enclosure_duration)
							 WHERE id = ?`,
						).bind(
							item.title,
							item.url,
							item.commentsUrl ?? null,
							item.author,
							excerpt,
							contentKey,
							willAutoSummarize ? "pending" : "skipped",
							displayMeta.wordCount,
							displayMeta.readingTimeMin,
							displayMeta.coverImageUrl,
							item.enclosureUrl ?? null,
							item.enclosureType ?? null,
							item.enclosureDuration ?? null,
							existing.id,
						),
					);
				} else {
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
								ai_meta_json = NULL,
								ai_score = NULL,
								ai_score_100 = NULL,
								ai_content_type = NULL,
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
				}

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
				if (hasMetaCols) {
					mutedStatements.push(
						env.DB.prepare(
							`INSERT OR IGNORE INTO articles (
								id, feed_id, guid, url, comments_url, title, author, published_at, fetched_at,
								excerpt, content_r2_key, fulltext_status, ai_status,
								is_read, is_muted, is_boosted, matched_rule_id, semantic_state,
								cover_image_url, enclosure_url, enclosure_type, enclosure_duration
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'rss', 'skipped', 1, 1, 0, ?, 2, ?, ?, ?, ?)`,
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
							item.leadImageUrl ?? null,
							item.enclosureUrl ?? null,
							item.enclosureType ?? null,
							item.enclosureDuration ?? null,
						),
					);
				} else {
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
				}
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
			const itemBaseUrl = s.item.url || s.parsed.siteUrl || s.feed.site_url || s.feed.feed_url;
			let contentKey: string | null = null;
			let excerpt: string;
			let displayMeta: ArticleDisplayMetadata;
			if (isFoldedDuplicate && dec!.skipR2Put) {
				excerpt = createExcerpt(s.item.contentHtml);
				displayMeta = computeArticleDisplayMetadata(s.item.contentHtml, {
					leadImageUrl: s.item.leadImageUrl,
					baseUrl: itemBaseUrl,
				});
			} else {
				const sanitized = await sanitizeHtml(s.item.contentHtml, {
					baseUrl: itemBaseUrl,
					articleTitle: s.item.title,
				});
				contentKey = `articles/${s.feed.id}/${s.articleId}/content.html`;
				await env.BUCKET.put(contentKey, sanitized, {
					httpMetadata: { contentType: "text/html; charset=utf-8" },
				});
				excerpt = createExcerpt(sanitized);
				displayMeta = computeArticleDisplayMetadata(sanitized, {
					leadImageUrl: s.item.leadImageUrl,
					baseUrl: itemBaseUrl,
				});
			}

			const effectiveCommentsUrl = fp.commentsUrl || s.item.commentsUrl || null;
			const initialSemanticState =
				s.feed.dedup_mode === "disabled" ||
				fp.isRoundup ||
				s.feed.type === "newsletter" ||
				countEffectiveWords(`${s.item.title} ${excerpt}`.trim()) < 10
					? 2
					: 0;

			if (isFoldedDuplicate && dec) {
				// Folded duplicate: ai_status='skipped', semantic_state=2, inherit read state if DB canonical was read
				if (hasMetaCols) {
					duplicateInsertStatements.push(
						env.DB.prepare(
							`INSERT OR IGNORE INTO articles (
								id, feed_id, guid, url, title, author, published_at, fetched_at,
								excerpt, content_r2_key, fulltext_status, ai_status,
								is_read, read_at, is_muted, is_boosted, matched_rule_id,
								canonical_url, canonical_url_hash, norm_title_hash, content_hash,
								simhash_hi, simhash_lo, comments_url,
								dedup_cluster_id, canonical_article_id, dedup_state,
								dedup_sibling_count, dedup_match_reason, dedup_score, semantic_state,
								word_count, reading_time_min, cover_image_url,
								enclosure_url, enclosure_type, enclosure_duration
							) VALUES (
								?, ?, ?, ?, ?, ?, ?, ?,
								?, ?, 'rss', 'skipped',
								COALESCE((SELECT is_read FROM articles WHERE id = ?), 0),
								(SELECT read_at FROM articles WHERE id = ?),
								0, ?, ?,
								?, ?, ?, ?,
								?, ?, ?,
								?, ?, 'duplicate',
								0, ?, ?, 2,
								?, ?, ?,
								?, ?, ?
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
							displayMeta.wordCount,
							displayMeta.readingTimeMin,
							displayMeta.coverImageUrl,
							s.item.enclosureUrl ?? null,
							s.item.enclosureType ?? null,
							s.item.enclosureDuration ?? null,
						),
					);
				} else {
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
				}
				state.insertedCount++;
				state.dedupedCount++;
			} else if (isPromotingWinner && dec) {
				// Insert temporarily attached to oldCanonicalId so promoteClusterCanonical atomically swaps & carries state/AI
				if (hasMetaCols) {
					canonicalInsertStatements.push(
						env.DB.prepare(
							`INSERT OR IGNORE INTO articles (
								id, feed_id, guid, url, title, author, published_at, fetched_at,
								excerpt, content_r2_key, fulltext_status, ai_status,
								is_muted, is_boosted, matched_rule_id,
								canonical_url, canonical_url_hash, norm_title_hash, content_hash,
								simhash_hi, simhash_lo, comments_url,
								dedup_cluster_id, canonical_article_id, dedup_state,
								dedup_sibling_count, dedup_match_reason, dedup_score, semantic_state,
								word_count, reading_time_min, cover_image_url,
								enclosure_url, enclosure_type, enclosure_duration
							) VALUES (
								?, ?, ?, ?, ?, ?, ?, ?,
								?, ?, 'rss', ?,
								0, ?, ?,
								?, ?, ?, ?,
								?, ?, ?,
								?, ?, 'duplicate',
								0, ?, ?, ?,
								?, ?, ?,
								?, ?, ?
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
							initialSemanticState,
							displayMeta.wordCount,
							displayMeta.readingTimeMin,
							displayMeta.coverImageUrl,
							s.item.enclosureUrl ?? null,
							s.item.enclosureType ?? null,
							s.item.enclosureDuration ?? null,
						),
					);
				} else {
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
								0, ?, ?, ?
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
							initialSemanticState,
						),
					);
				}
				state.insertedCount++;
				survivingNewIds.push(s.articleId);
				state.newArticles.push({ id: s.articleId, title: s.item.title });
				state.workflowArticles.push({ id: s.articleId, isResync: false });
			} else {
				// Standalone or intra-batch canonical winner
				const clusterMeta = batchCanonicalCluster.get(s.articleId);
				if (hasMetaCols) {
					canonicalInsertStatements.push(
						env.DB.prepare(
							`INSERT OR IGNORE INTO articles (
								id, feed_id, guid, url, title, author, published_at, fetched_at,
								excerpt, content_r2_key, fulltext_status, ai_status,
								is_muted, is_boosted, matched_rule_id,
								canonical_url, canonical_url_hash, norm_title_hash, content_hash,
								simhash_hi, simhash_lo, comments_url,
								dedup_cluster_id, canonical_article_id, dedup_state,
								dedup_sibling_count, semantic_state,
								word_count, reading_time_min, cover_image_url,
								enclosure_url, enclosure_type, enclosure_duration
							) VALUES (
								?, ?, ?, ?, ?, ?, ?, ?,
								?, ?, 'rss', ?,
								0, ?, ?,
								?, ?, ?, ?,
								?, ?, ?,
								?, NULL, ?,
								0, ?,
								?, ?, ?,
								?, ?, ?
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
							initialSemanticState,
							displayMeta.wordCount,
							displayMeta.readingTimeMin,
							displayMeta.coverImageUrl,
							s.item.enclosureUrl ?? null,
							s.item.enclosureType ?? null,
							s.item.enclosureDuration ?? null,
						),
					);
				} else {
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
								0, ?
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
							initialSemanticState,
						),
					);
				}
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
				await syncArticleMetadataAfterFulltext(env, articleId, { byline: ft.byline }).catch(() => {});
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
				const bodyText = decodeFeedResponse(await res.arrayBuffer(), res.headers.get("content-type"));
				const parsed = parseFeedText(bodyText, row.feed_url);
				const matched = findMatchingFeedItem(parsed.items, row.guid, row.url);
				if (matched) {
					const itemBaseUrl = matched.url || parsed.siteUrl || row.site_url || row.feed_url;
					const sanitized = await sanitizeHtml(matched.contentHtml, {
						baseUrl: itemBaseUrl,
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
					const displayMeta = computeArticleDisplayMetadata(sanitized, {
						leadImageUrl: matched.leadImageUrl,
						baseUrl: itemBaseUrl,
					});
					const hasMetaCols = await hasDisplayMetadataColumns(env.DB);
					if (hasMetaCols) {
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
								ai_points_json = '[]',
								ai_tags_json = '[]',
								ai_meta_json = NULL,
								ai_score = NULL,
								ai_score_100 = NULL,
								ai_content_type = NULL,
								ai_status = 'pending',
								ai_error = NULL,
								word_count = ?,
								reading_time_min = ?,
								cover_image_url = ?,
								enclosure_url = COALESCE(?, enclosure_url),
								enclosure_type = COALESCE(?, enclosure_type),
								enclosure_duration = COALESCE(?, enclosure_duration)
							 WHERE id = ?`,
						)
							.bind(
								matched.title,
								matched.url,
								matched.author,
								excerpt,
								contentKey,
								displayMeta.wordCount,
								displayMeta.readingTimeMin,
								displayMeta.coverImageUrl,
								matched.enclosureUrl ?? null,
								matched.enclosureType ?? null,
								matched.enclosureDuration ?? null,
								row.id,
							)
							.run();
					} else {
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
								ai_points_json = '[]',
								ai_tags_json = '[]',
								ai_meta_json = NULL,
								ai_score = NULL,
								ai_score_100 = NULL,
								ai_content_type = NULL,
								ai_status = 'pending',
								ai_error = NULL
							 WHERE id = ?`,
						)
							.bind(matched.title, matched.url, matched.author, excerpt, contentKey, row.id)
							.run();
					}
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
		await syncArticleMetadataAfterFulltext(env, articleId, { byline: ft.byline }).catch(() => {});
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
