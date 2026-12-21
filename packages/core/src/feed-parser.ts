import { XMLParser } from "fast-xml-parser";
import { decodeHtmlEntities, escapeHtmlText } from "./markdown.js";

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

function toArray<T>(value: T | T[] | undefined | null): T[] {
	if (value == null) return [];
	return Array.isArray(value) ? value : [value];
}

function isSafeHttpUrl(raw: string): boolean {
	try {
		const u = new URL(raw);
		return u.protocol === "http:" || u.protocol === "https:";
	} catch {
		return false;
	}
}

function parseCharsetFromContentType(contentType: string | null | undefined): string | null {
	if (!contentType) return null;
	const match = /charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;,]+))/i.exec(contentType);
	const raw = (match?.[1] || match?.[2] || match?.[3] || "").trim();
	return raw || null;
}

function sniffBomCharset(bytes: Uint8Array): string | null {
	if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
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
			// Try next encoding
		}
	}
	return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes);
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
	}
	return "";
}

function unwrapCdata(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith("<![CDATA[") && trimmed.endsWith("]]>")) {
		return trimmed.slice(9, -3).trim();
	}
	return trimmed;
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
			return plainTextToHtmlParagraphs(wasCdata ? unwrapped : decodeHtmlEntities(unwrapped));
		}
		if (wasCdata || contentType === "xhtml") return unwrapped;
		return decodeHtmlEntities(trimmed);
	}
	return "";
}

function resolveFeedUrl(raw: string | null | undefined, baseUrl: string): string | null {
	if (!raw) return null;
	let trimmed = decodeHtmlEntities(raw).trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("//")) trimmed = `https:${trimmed}`;
	if (/^https?:\/\//i.test(trimmed)) return isSafeHttpUrl(trimmed) ? trimmed : null;
	try {
		const resolved = new URL(trimmed, baseUrl).toString();
		return isSafeHttpUrl(resolved) ? resolved : null;
	} catch {
		return null;
	}
}

function extractAtomLink(linkNode: unknown): string | null {
	const links = toArray(linkNode);
	for (const link of links) {
		if (typeof link === "string") return link;
		if (link && typeof link === "object") {
			const obj = link as Record<string, unknown>;
			const rel = String(obj["@_rel"] || "alternate").toLowerCase();
			if (rel === "alternate" && typeof obj["@_href"] === "string") return obj["@_href"];
		}
	}
	for (const link of links) {
		if (link && typeof link === "object") {
			const obj = link as Record<string, unknown>;
			if (typeof obj["@_href"] === "string") return obj["@_href"];
		}
	}
	return null;
}

function parseDateToUnix(raw: unknown): number | null {
	const str = extractText(raw);
	if (!str) return null;
	const ms = Date.parse(str);
	if (!Number.isNaN(ms) && ms > 0) {
		const sec = Math.floor(ms / 1000);
		const maxAllowed = Math.floor(Date.now() / 1000) + 3600;
		return Math.min(sec, maxAllowed);
	}
	return null;
}

function extractDateFromUrl(url: string | null | undefined): number | null {
	if (!url) return null;
	// Match /2026/12/10/ or /2026-12-10 or 20261210 in URL paths
	const ymd = /(?:^|[/\-_])(20\d{2})[/\-](0[1-9]|1[0-2])[/\-](0[1-9]|[12]\d|3[01])(?:$|[/\-_.?])/.exec(url);
	if (ymd) {
		const ms = Date.UTC(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), 12, 0, 0);
		if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
	}
	return null;
}

function resolveItemPublishedAt(params: {
	rawCandidates: unknown[];
	url: string | null;
	channelDate: number | null;
	index: number;
}): number {
	for (const candidate of params.rawCandidates) {
		const parsed = parseDateToUnix(candidate);
		if (parsed !== null) return parsed;
	}
	const fromUrl = extractDateFromUrl(params.url);
	if (fromUrl !== null) return fromUrl;
	if (params.channelDate !== null) {
		// Preserve feed order without giving every item the exact same second
		return Math.max(0, params.channelDate - params.index);
	}
	// Truly undated item: 0 avoids polluting `--since 24h` and pinning above dated items
	return 0;
}

function decodeFieldText(raw: string): string {
	return raw ? decodeHtmlEntities(raw).replace(/\s+/g, " ").trim() : "";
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
				date_published?: string;
				date_modified?: string;
				author?: { name?: string };
				authors?: Array<{ name?: string }>;
			}>;
		};

		const siteUrl = resolveFeedUrl(json.home_page_url, feedUrl);
		const docBase = siteUrl || feedUrl;
		const items: ParsedFeedItem[] = (json.items || []).slice(0, 100).map((item, index) => {
			const url = resolveFeedUrl(item.url || item.external_url, docBase);
			const guid = item.id || url || `${feedUrl}#${index}`;
			const title = (item.title || "Untitled").trim();
			const contentHtml =
				item.content_html ||
				(item.content_text
					? plainTextToHtmlParagraphs(item.content_text)
					: item.summary
						? plainTextToHtmlParagraphs(item.summary)
						: "");
			const author = item.authors?.[0]?.name?.trim() || item.author?.name?.trim() || null;
			return {
				guid,
				title,
				url,
				author,
				publishedAt: resolveItemPublishedAt({
					rawCandidates: [item.date_published, item.date_modified],
					url,
					channelDate: null,
					index,
				}),
				contentHtml,
			};
		});

		return {
			title: (json.title || feedUrl).trim(),
			siteUrl,
			description: json.description?.trim() || null,
			iconUrl: resolveFeedUrl(json.favicon || json.icon, docBase),
			items,
		};
	}

	// 2. XML: Atom / RSS 2.0 / RDF
	const doc = xmlParser.parse(trimmed) as Record<string, unknown>;

	if (doc.feed && typeof doc.feed === "object") {
		const feed = doc.feed as Record<string, unknown>;
		const siteUrl = resolveFeedUrl(extractAtomLink(feed.link), feedUrl);
		const docBase = siteUrl || feedUrl;
		const entries = toArray(feed.entry);
		const channelDate = parseDateToUnix(feed.updated || feed.published);
		const items: ParsedFeedItem[] = entries.slice(0, 100).map((entry, index) => {
			const e = entry as Record<string, unknown>;
			const url = resolveFeedUrl(extractAtomLink(e.link), docBase);
			const guid = extractText(e.id) || url || `${feedUrl}#${index}`;
			const title = decodeFieldText(extractText(e.title)) || "Untitled";
			const authorObj = e.author as Record<string, unknown> | undefined;
			const rawAuthor = authorObj ? extractText(authorObj.name) || extractText(authorObj) : "";
			const author = rawAuthor ? decodeFieldText(rawAuthor) : null;
			const contentHtml = extractAtomBody(e.content) || extractAtomBody(e.summary) || "";
			return {
				guid,
				title,
				url,
				author,
				publishedAt: resolveItemPublishedAt({
					rawCandidates: [e.published, e.updated, e["dc:date"], e.issued, e.modified],
					url,
					channelDate,
					index,
				}),
				contentHtml,
			};
		});

		return {
			title: decodeFieldText(extractText(feed.title)) || feedUrl,
			siteUrl,
			description: decodeFieldText(extractText(feed.subtitle)) || null,
			iconUrl: resolveFeedUrl(extractText(feed.icon) || extractText(feed.logo), docBase),
			items,
		};
	}

	const rss = doc.rss as Record<string, unknown> | undefined;
	const rdf = doc["rdf:RDF"] as Record<string, unknown> | undefined;
	const channel = (rss?.channel || rdf?.channel) as Record<string, unknown> | undefined;
	if (channel) {
		const siteUrl = resolveFeedUrl(extractText(channel.link), feedUrl);
		const docBase = siteUrl || feedUrl;
		const rawItems = toArray(channel.item ?? rdf?.item);
		const channelDate = parseDateToUnix(channel.pubDate || channel.lastBuildDate || channel["dc:date"]);
		const items: ParsedFeedItem[] = rawItems.slice(0, 100).map((entry, index) => {
			const item = entry as Record<string, unknown>;
			const url = resolveFeedUrl(extractText(item.link), docBase);
			const guid = extractText(item.guid) || url || `${feedUrl}#${index}`;
			const title = decodeFieldText(extractText(item.title)) || "Untitled";
			const contentHtml =
				extractText(item["content:encoded"]) ||
				extractText(item.content) ||
				extractText(item.description) ||
				extractText(item.summary) ||
				"";
			const rawAuthor =
				extractText(item["dc:creator"]) || extractText(item.author) || extractText(item.creator) || "";
			return {
				guid,
				title,
				url,
				author: rawAuthor ? decodeFieldText(rawAuthor) : null,
				publishedAt: resolveItemPublishedAt({
					rawCandidates: [item.pubDate, item["dc:date"], item.updated, item.published, item.date],
					url,
					channelDate,
					index,
				}),
				contentHtml,
			};
		});

		const imageObj = channel.image as Record<string, unknown> | undefined;
		return {
			title: decodeFieldText(extractText(channel.title)) || feedUrl,
			siteUrl,
			description: decodeFieldText(extractText(channel.description)) || null,
			iconUrl: resolveFeedUrl(imageObj ? extractText(imageObj.url) : "", docBase),
			items,
		};
	}

	throw new Error("Unsupported or invalid RSS/Atom/JSON Feed format");
}
