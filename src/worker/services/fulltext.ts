import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import {
	type DomElementLike,
	isPlaceholderImageSrc,
	pickBestSrcFromSrcset,
	promoteLazyImageElement,
} from "../../shared/article-dom";
import type { FulltextMode, FulltextStatus } from "../../shared/types";
import { isSafeHttpUrl } from "./crypto";
import { recheckCanonicalAfterFulltext } from "./dedup";
import { countEffectiveWords, createExcerpt, htmlToPlainText, sanitizeHtml } from "./sanitizer";

const TRUNCATION_PATTERNS = [
	/\.\.\.\s*$/,
	/…\s*$/,
	/read more\s*$/i,
	/continue reading\s*$/i,
	/view full post/i,
	/阅读全文/,
	/点击查看全文/,
	/继续阅读/,
];

const BLOCKED_PAGE_PATTERNS = [
	/closed\s+ipv6\s+access/i,
	/已关闭\s*ipv6\s*访问/i,
	/please\s+refresh\s+the\s+local\s+dns\s+cache/i,
	/checking\s+your\s+browser\s+before\s+accessing/i,
	/enable\s+javascript\s+and\s+cookies\s+to\s+continue/i,
	/attention\s+required!\s*\|\s*cloudflare/i,
	/verify\s+you\s+are\s+human/i,
	/sorry,\s+you\s+have\s+been\s+blocked/i,
];

const SHORT_BLOCKED_PAGE_PATTERNS = [
	/just\s+a\s+moment/i,
	/access\s+denied/i,
	/403\s+forbidden/i,
	/please\s+turn\s+javascript\s+on/i,
	/ray\s+id:/i,
];

export function isBlockedOrErrorPage(plainText: string, pageTitle?: string | null): boolean {
	const combined = `${pageTitle || ""}\n${plainText}`.trim();
	if (!combined) return true;
	if (BLOCKED_PAGE_PATTERNS.some((re) => re.test(combined))) return true;
	if (plainText.length < 800 && SHORT_BLOCKED_PAGE_PATTERNS.some((re) => re.test(combined))) {
		return true;
	}
	return false;
}

export function shouldAttemptFulltext(
	existingHtml: string,
	mode: FulltextMode,
	force = false,
): boolean {
	if (force) return true;
	if (mode === "off") return false;
	if (mode === "always" || mode === "browser") return true;

	const plain = htmlToPlainText(existingHtml);
	if (countEffectiveWords(plain) < 180) return true;
	if (TRUNCATION_PATTERNS.some((re) => re.test(plain))) return true;
	return false;
}

export interface FulltextResult {
	html: string;
	status: FulltextStatus;
	title?: string;
	byline?: string | null;
	dir?: string | null;
}

function parseCharsetFromContentType(contentType: string): string | null {
	const match = /charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;,]+))/i.exec(contentType);
	const raw = (match?.[1] || match?.[2] || match?.[3] || "").trim();
	return raw || null;
}

function sniffCharsetFromHtmlPrefix(bytes: Uint8Array): string | null {
	if (bytes.length === 0) return null;
	// Check BOM first
	if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
		return "utf-8";
	}
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
		return "utf-16le";
	}
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
		return "utf-16be";
	}

	const headBytes = bytes.subarray(0, Math.min(bytes.length, 4096));
	let headAscii = "";
	for (let i = 0; i < headBytes.length; i++) {
		headAscii += String.fromCharCode(headBytes[i]);
	}

	// Matches <meta charset="gbk"> and <meta http-equiv="Content-Type" content="text/html; charset=gb2312">
	const metaRe = /<meta\b[^>]*>/gi;
	for (const match of headAscii.matchAll(metaRe)) {
		const tag = match[0];
		const directCharset = /\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'>;/]+))/i.exec(tag);
		if (directCharset) {
			const candidate = (directCharset[1] || directCharset[2] || directCharset[3] || "").trim();
			if (candidate) return candidate;
		}
		if (/\bhttp-equiv\s*=\s*(?:"content-type"|'content-type'|content-type)\b/i.test(tag)) {
			const contentAttr = /\bcontent\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(tag);
			const contentVal = contentAttr?.[1] || contentAttr?.[2] || "";
			const fromHttpEquiv = parseCharsetFromContentType(contentVal);
			if (fromHttpEquiv) return fromHttpEquiv;
		}
	}
	return null;
}

/**
 * Decodes an HTML response ArrayBuffer using charset sniffed from the HTTP
 * `Content-Type` header and/or initial `<meta charset>` / `http-equiv="content-type"`,
 * falling back cleanly to UTF-8.
 */
export function decodeHtmlResponse(buffer: ArrayBuffer, contentTypeHeader = ""): string {
	const bytes = new Uint8Array(buffer);
	if (bytes.byteLength === 0) return "";

	const headerCharset = parseCharsetFromContentType(contentTypeHeader);
	const metaCharset = headerCharset ? null : sniffCharsetFromHtmlPrefix(bytes);
	const chosen = (headerCharset || metaCharset || "utf-8").trim().toLowerCase();

	try {
		return new TextDecoder(chosen).decode(bytes);
	} catch {
		return new TextDecoder("utf-8").decode(bytes);
	}
}

function countHtmlImages(html: string): number {
	const matches = html.match(/<img\b[^>]*>/gi);
	return matches ? matches.length : 0;
}

export function shouldOverwriteWithFulltext(params: {
	existingHtml: string;
	extractedHtml: string;
	force?: boolean;
}): boolean {
	if (params.force) return true;
	const existingLen = htmlToPlainText(params.existingHtml).length;
	const extractedLen = htmlToPlainText(params.extractedHtml).length;
	if (extractedLen < existingLen * 0.9 && existingLen > 400) {
		return false;
	}
	const existingImgCount = countHtmlImages(params.existingHtml);
	const extractedImgCount = countHtmlImages(params.extractedHtml);
	if (existingImgCount > 0 && extractedImgCount === 0) {
		// Only overwrite an image-bearing RSS item with a 0-image scrape when RSS was just a tiny stub
		return existingLen < 120 && extractedLen >= 600;
	}
	return true;
}

function queryElements(root: { querySelectorAll(sel: string): ArrayLike<unknown> }, selector: string): DomElementLike[] {
	return Array.from(root.querySelectorAll(selector)) as DomElementLike[];
}

function applyBaseHref(document: ReturnType<typeof parseHTML>["document"], finalUrl: string): void {
	try {
		for (const existingBase of queryElements(document, "base")) {
			existingBase.remove();
		}
		const baseEl = document.createElement("base");
		baseEl.setAttribute("href", finalUrl);
		if (document.head) {
			document.head.insertBefore(baseEl, document.head.firstChild);
		} else if (document.documentElement) {
			const head = document.createElement("head");
			head.appendChild(baseEl);
			document.documentElement.insertBefore(head, document.documentElement.firstChild);
		}
	} catch {
		// ignore if DOM structure doesn't permit injecting <base>
	}
}

/**
 * Lightweight pre-pass before `@mozilla/readability` runs:
 * unlocks hidden WeChat `#js_content` / `.rich_media_content` containers,
 * rescues `<noscript>` images, and promotes lazy-load attributes (WeChat `data-src`,
 * Jianshu `data-original-src`, Zhihu `data-actualsrc`, UEditor `_src`, etc.) so
 * Readability preserves them instead of stripping `<noscript>` or missing non-extension URLs.
 */
export function preNormalizeLazyImagesForReadability(
	document: ReturnType<typeof parseHTML>["document"],
): void {
	const root = document.body || document.documentElement;
	if (!root) return;

	// Unlock WeChat Official Account content containers that ship with visibility:hidden / opacity:0
	for (const wxEl of queryElements(root, "#js_content, .rich_media_content")) {
		wxEl.removeAttribute("hidden");
		const style = wxEl.getAttribute("style");
		if (style) {
			const cleaned = style
				.replace(/(?:^|;)\s*visibility\s*:\s*hidden\s*(?:!important)?\s*(?=;|$)/gi, "")
				.replace(/(?:^|;)\s*opacity\s*:\s*0+(?:\.0+)?\s*(?:!important)?\s*(?=;|$)/gi, "")
				.replace(/^\s*;+\s*|\s*;+\s*$/g, "")
				.trim();
			if (cleaned) {
				wxEl.setAttribute("style", cleaned);
			} else {
				wxEl.removeAttribute("style");
			}
		}
	}

	for (const noscript of queryElements(root, "noscript")) {
		const parent = noscript.parentNode as DomElementLike | null;
		if (!parent || typeof parent.insertBefore !== "function") {
			noscript.remove();
			continue;
		}
		const pictures = queryElements(noscript, "picture");
		const imgsInPictures = new Set<DomElementLike>();
		for (const pic of pictures) {
			for (const img of queryElements(pic, "img")) {
				imgsInPictures.add(img);
			}
		}
		const looseImgs = queryElements(noscript, "img").filter((img) => !imgsInPictures.has(img));
		const rescueNodes = [...pictures, ...looseImgs];
		for (const node of rescueNodes) {
			parent.insertBefore(node, noscript);
		}
		noscript.remove();
	}

	for (const img of queryElements(root, "img")) {
		promoteLazyImageElement(img);
	}

	for (const picture of queryElements(root, "picture")) {
		const img = picture.querySelector("img");
		if (!img) continue;
		if (isPlaceholderImageSrc(img.getAttribute("src"))) {
			for (const srcEl of queryElements(picture, "source")) {
				const best = pickBestSrcFromSrcset(srcEl.getAttribute("srcset") || srcEl.getAttribute("data-srcset"));
				if (best && !isPlaceholderImageSrc(best)) {
					img.setAttribute("src", best);
					break;
				}
			}
		}
	}
}

interface ExtractedFulltextPayload {
	html: string;
	finalUrl: string;
	canonicalLink: string | null;
	byline?: string | null;
	dir?: string | null;
}

function extractCanonicalLinkFromDocument(
	document: ReturnType<typeof parseHTML>["document"],
	baseUrl: string,
): string | null {
	const tryResolve = (raw: string | null | undefined): string | null => {
		if (!raw) return null;
		const trimmed = raw.trim();
		if (!trimmed) return null;
		try {
			const resolved = new URL(trimmed, baseUrl).toString();
			return isSafeHttpUrl(resolved) ? resolved : null;
		} catch {
			return null;
		}
	};

	for (const link of queryElements(document, "link[rel][href]")) {
		const rel = (link.getAttribute("rel") || "").toLowerCase().trim();
		if (rel.split(/\s+/).includes("canonical")) {
			const resolved = tryResolve(link.getAttribute("href"));
			if (resolved) return resolved;
		}
	}

	for (const meta of queryElements(document, "meta[property][content], meta[name][content]")) {
		const prop = (meta.getAttribute("property") || meta.getAttribute("name") || "").toLowerCase().trim();
		if (prop === "og:url") {
			const resolved = tryResolve(meta.getAttribute("content"));
			if (resolved) return resolved;
		}
	}

	return null;
}

/**
 * Tier 2: Lightweight HTTP fetch + linkedom + @mozilla/readability
 */
async function extractViaFetch(
	url: string,
	articleTitle?: string | null,
): Promise<ExtractedFulltextPayload | null> {
	if (!isSafeHttpUrl(url)) return null;

	const res = await fetch(url, {
		headers: {
			"User-Agent":
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
			Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
			"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
		},
		redirect: "follow",
		signal: AbortSignal.timeout(12_000),
	});

	if (!res.ok) return null;
	const contentType = res.headers.get("content-type") || "";
	if (!contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
		return null;
	}

	const rawHtml = decodeHtmlResponse(await res.arrayBuffer(), contentType);
	if (!rawHtml || rawHtml.length < 200) return null;

	const finalUrl = res.url && isSafeHttpUrl(res.url) ? res.url : url;
	const { document } = parseHTML(rawHtml);
	const canonicalLink = extractCanonicalLinkFromDocument(document, finalUrl);
	// Provide final post-redirect base URI & promote lazy images before Readability runs
	applyBaseHref(document, finalUrl);
	preNormalizeLazyImagesForReadability(document);

	const reader = new Readability(
		document as unknown as ConstructorParameters<typeof Readability>[0],
		{ keepClasses: true },
	);
	const parsed = reader.parse();
	if (!parsed?.content) return null;

	const cleaned = await sanitizeHtml(parsed.content, {
		baseUrl: finalUrl,
		articleTitle: articleTitle || parsed.title,
	});
	const plain = htmlToPlainText(cleaned);
	if (isBlockedOrErrorPage(plain, parsed.title || document.title)) return null;
	const byline = parsed.byline?.trim() || null;
	const dir = parsed.dir?.trim() || null;
	return plain.length >= 180 ? { html: cleaned, finalUrl, canonicalLink, byline, dir } : null;
}

/**
 * Tier 3: Cloudflare Browser Run native Worker binding (`env.BROWSER.quickAction("content", ...)`).
 * Gracefully returns null if unavailable (e.g. offline local dev without remote binding).
 */
async function extractViaBrowserRun(
	env: Env,
	url: string,
	articleTitle?: string | null,
): Promise<ExtractedFulltextPayload | null> {
	if (!isSafeHttpUrl(url) || !env.BROWSER) return null;

	try {
		const res = await env.BROWSER.quickAction("content", {
			url,
			gotoOptions: { waitUntil: "networkidle2", timeout: 20_000 },
			rejectResourceTypes: ["image", "media", "font", "stylesheet"],
		});

		if (!res.ok) return null;
		const json = (await res.json()) as { success?: boolean; result?: string; url?: string };
		if (json.success && typeof json.result === "string" && json.result.length > 200) {
			const finalUrl = json.url && isSafeHttpUrl(json.url) ? json.url : url;
			const { document } = parseHTML(json.result);
			const canonicalLink = extractCanonicalLinkFromDocument(document, finalUrl);
			applyBaseHref(document, finalUrl);
			preNormalizeLazyImagesForReadability(document);
			const reader = new Readability(
				document as unknown as ConstructorParameters<typeof Readability>[0],
				{ keepClasses: true },
			);
			const parsed = reader.parse();
			// Never fall back to raw full-page HTML (nav/sidebar/footer); at most fall back to <article>/<main>
			const fallbackMain = !parsed?.content ? document.querySelector("article, main")?.innerHTML || null : null;
			const candidate = parsed?.content || fallbackMain;
			if (!candidate) return null;
			const cleaned = await sanitizeHtml(candidate, {
				baseUrl: finalUrl,
				articleTitle: articleTitle || parsed?.title,
			});
			const plain = htmlToPlainText(cleaned);
			if (!isBlockedOrErrorPage(plain, parsed?.title || document.title) && plain.length >= 150) {
				const byline = parsed?.byline?.trim() || null;
				const dir = parsed?.dir?.trim() || null;
				return { html: cleaned, finalUrl, canonicalLink, byline, dir };
			}
		}
	} catch (err) {
		console.error(
			JSON.stringify({
				message: "Browser Run quickAction extraction failed",
				url,
				error: err instanceof Error ? err.message : String(err),
			}),
		);
	}

	return null;
}

export async function extractFulltextForArticle(
	env: Env,
	articleId: string,
	options: { force?: boolean; preferBrowser?: boolean } = {},
): Promise<{
	status: FulltextStatus;
	updated: boolean;
	excerpt?: string;
	byline?: string | null;
	dir?: string | null;
	foldedAsDuplicate?: boolean;
	canonicalArticleId?: string | null;
}> {
	const row = await env.DB.prepare(
		`SELECT a.id, a.feed_id, a.title, a.url, a.content_r2_key, a.fulltext_status, f.fulltext_mode
		 FROM articles a
		 JOIN feeds f ON f.id = a.feed_id
		 WHERE a.id = ?`,
	)
		.bind(articleId)
		.first<{
			id: string;
			feed_id: string;
			title: string;
			url: string | null;
			content_r2_key: string | null;
			fulltext_status: FulltextStatus;
			fulltext_mode: FulltextMode;
		}>();

	if (!row || !row.url) {
		return { status: row?.fulltext_status ?? "failed", updated: false };
	}

	const existingObj = row.content_r2_key ? await env.BUCKET.get(row.content_r2_key) : null;
	const existingHtml = existingObj ? await existingObj.text() : "";

	if (!shouldAttemptFulltext(existingHtml, row.fulltext_mode, options.force)) {
		return { status: row.fulltext_status, updated: false };
	}

	const useBrowserFirst = options.preferBrowser || row.fulltext_mode === "browser";
	let extracted: ExtractedFulltextPayload | null = null;
	let newStatus: FulltextStatus = row.fulltext_status;

	if (!useBrowserFirst) {
		try {
			extracted = await extractViaFetch(row.url, row.title);
			if (extracted) {
				newStatus = "fetched";
			}
		} catch (err) {
			console.error(
				JSON.stringify({
					message: "Tier 2 fetch fulltext failed",
					articleId,
					url: row.url,
					error: err instanceof Error ? err.message : String(err),
				}),
			);
		}
	}

	// Fallback to Tier 3 Browser Run when Tier 2 failed or browser mode is explicitly requested
	if (!extracted) {
		extracted = await extractViaBrowserRun(env, row.url, row.title);
		if (extracted) {
			newStatus = "browser";
		} else if (useBrowserFirst) {
			// If browser mode was preferred but unavailable, still try lightweight fetch as fallback
			try {
				extracted = await extractViaFetch(row.url, row.title);
				if (extracted) {
					newStatus = "fetched";
				}
			} catch {
				// ignore
			}
		}
	}

	if (!extracted) {
		if (options.force) {
			await env.DB.prepare("UPDATE articles SET fulltext_status = 'failed' WHERE id = ?")
				.bind(articleId)
				.run();
			return { status: "failed", updated: false };
		}
		return { status: row.fulltext_status, updated: false };
	}

	// Only overwrite if extracted content is meaningfully richer and does not wipe out RSS images
	if (!shouldOverwriteWithFulltext({ existingHtml, extractedHtml: extracted.html, force: options.force })) {
		return { status: row.fulltext_status, updated: false };
	}

	const contentKey = row.content_r2_key || `articles/${row.feed_id}/${row.id}/content.html`;
	await env.BUCKET.put(contentKey, extracted.html, {
		httpMetadata: { contentType: "text/html; charset=utf-8" },
	});

	const excerpt = createExcerpt(extracted.html);
	// Invalidate stale translation_r2_key since article body HTML has changed.
	// Intentionally preserve existing ai_tldr / ai_points_json / ai_meta_json so the UI can detect
	// stale snippet-based summaries (`fulltext_status` in ['fetched','browser'] && `ai_meta.summary_source === 'rss'`)
	// and offer an explicit refresh CTA.
	await env.DB.prepare(
		"UPDATE articles SET content_r2_key = ?, fulltext_status = ?, excerpt = ?, translation_r2_key = NULL WHERE id = ?",
	)
		.bind(contentKey, newStatus, excerpt, articleId)
		.run();

	// Tail-of-fulltext canonical recheck (0 extra Workflow steps): persists resolved redirect/rel=canonical
	// & fulltext content_hash and folds or promotes before ai-summarize runs.
	let foldedAsDuplicate = false;
	let canonicalArticleId: string | null = null;
	try {
		const recheck = await recheckCanonicalAfterFulltext(env, articleId, {
			finalUrl: extracted.finalUrl,
			canonicalLink: extracted.canonicalLink,
			extractedHtml: extracted.html,
		});
		foldedAsDuplicate = recheck.action === "folded_self";
		canonicalArticleId = recheck.canonicalArticleId;
	} catch (recheckErr) {
		console.error(
			JSON.stringify({
				message: "post-fulltext canonical recheck failed",
				articleId,
				error: recheckErr instanceof Error ? recheckErr.message : String(recheckErr),
			}),
		);
	}

	return {
		status: newStatus,
		updated: true,
		excerpt,
		byline: extracted.byline ?? null,
		dir: extracted.dir ?? null,
		foldedAsDuplicate,
		canonicalArticleId,
	};
}
