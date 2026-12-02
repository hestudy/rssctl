import { parseHTML } from "linkedom";
import { type DomDocumentLike, normalizeArticleDocument } from "../../shared/article-dom";
import { buildSignedImageProxyPath, isSafeHttpUrl } from "./crypto";

const TRACKER_PATTERNS = [
	/open\.substack\.com\/o\//i,
	/list-manage\.com\/track\/open/i,
	/mandrillapp\.com\/track\/open/i,
	/sendgrid\.net\/wf\/open/i,
	/mailgun\./i,
	/beehiiv\.com\/.*\/open/i,
	/convertkit-mail\d?\.com/i,
	/pixel\.(wp|quantserve|facebook|twitter)\./i,
	/\/track\/open/i,
	/1x1\.(gif|png)/i,
	/spacer\.(gif|png)/i,
];

function isTrackingPixel(src: string, width: string | null, height: string | null): boolean {
	if ((width === "1" || width === "0") && (height === "1" || height === "0")) {
		return true;
	}
	return TRACKER_PATTERNS.some((pattern) => pattern.test(src));
}

function resolveUrl(raw: string, baseUrl?: string | null): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^(javascript|vbscript|data:text\/html):/i.test(trimmed)) {
		return null;
	}
	if (trimmed.startsWith("data:image/")) {
		return trimmed;
	}
	try {
		const resolved = baseUrl ? new URL(trimmed, baseUrl).toString() : new URL(trimmed).toString();
		return isSafeHttpUrl(resolved) ? resolved : null;
	} catch {
		return null;
	}
}

export interface SanitizeOptions {
	baseUrl?: string | null;
	imageProxySecret?: string;
	articleTitle?: string | null;
}

/**
 * Two-stage HTML sanitizer:
 * 1. Structural DOM normalization via `linkedom` (unwraps newsletter layout tables,
 *    rescues `<noscript>` / lazy images, collapses code-highlight tables, strips polluting
 *    classes & legacy presentation attributes, converts safe iframes to embed cards).
 * 2. Streaming security & URL-rewrite pass via Cloudflare's native `HTMLRewriter`
 *    (strips scripts/event handlers, resolves relative URLs, strips tracking pixels,
 *    and signs images through `/api/image-proxy`).
 */
export async function sanitizeHtml(rawHtml: string, options: SanitizeOptions = {}): Promise<string> {
	if (!rawHtml || !rawHtml.trim()) return "";

	const { baseUrl, imageProxySecret, articleTitle } = options;

	let preNormalized = rawHtml;
	try {
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${rawHtml}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike, { articleTitle });
		preNormalized = document.body?.innerHTML || rawHtml;
	} catch {
		preNormalized = rawHtml;
	}

	const rewriter = new HTMLRewriter()
		.on("script, style, iframe, object, embed, form, input, button, textarea, select, meta, link, base, noscript", {
			element(el) {
				el.remove();
			},
		})
		.on("*", {
			element(el) {
				const attrsToRemove: string[] = [];
				for (const [name, value] of el.attributes) {
					const lower = name.toLowerCase();
					if (
						lower.startsWith("on") ||
						lower === "style" ||
						lower === "srcdoc" ||
						lower === "formaction" ||
						lower === "xmlns"
					) {
						attrsToRemove.push(name);
						continue;
					}
					if ((lower === "href" || lower === "src" || lower === "xlink:href") && /^\s*javascript:/i.test(value)) {
						attrsToRemove.push(name);
					}
				}
				for (const attr of attrsToRemove) {
					el.removeAttribute(attr);
				}
			},
		})
		.on("a", {
			element(el) {
				const href = el.getAttribute("href");
				if (!href) return;
				const resolved = resolveUrl(href, baseUrl);
				if (!resolved) {
					el.removeAttribute("href");
					return;
				}
				el.setAttribute("href", resolved);
				el.setAttribute("target", "_blank");
				el.setAttribute("rel", "noopener noreferrer nofollow");
			},
		})
		.on("img", {
			async element(el) {
				const rawSrc =
					el.getAttribute("src") ||
					el.getAttribute("data-src") ||
					el.getAttribute("data-original") ||
					el.getAttribute("data-lazy-src");
				const width = el.getAttribute("width");
				const height = el.getAttribute("height");

				if (!rawSrc || isTrackingPixel(rawSrc, width, height)) {
					el.remove();
					return;
				}

				const resolved = resolveUrl(rawSrc, baseUrl);
				if (!resolved) {
					el.remove();
					return;
				}

				if (imageProxySecret && !resolved.startsWith("data:image/")) {
					const proxied = await buildSignedImageProxyPath(resolved, imageProxySecret);
					el.setAttribute("src", proxied);
					el.setAttribute("data-original-src", resolved);
				} else {
					el.setAttribute("src", resolved);
				}

				el.removeAttribute("srcset");
				el.removeAttribute("data-src");
				el.removeAttribute("data-original");
				el.removeAttribute("data-lazy-src");
				el.setAttribute("loading", "lazy");
				el.setAttribute("referrerpolicy", "no-referrer");
			},
		});

	const transformed = rewriter.transform(
		new Response(preNormalized, { headers: { "content-type": "text/html; charset=utf-8" } }),
	);
	return transformed.text();
}

export function htmlToPlainText(html: string): string {
	return html
		.replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<\/(p|div|li|h[1-6]|blockquote|tr|br|article|section)>/gi, "\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/[ \t]{2,}/g, " ")
		.trim();
}

export function createExcerpt(htmlOrText: string, maxLength = 260): string {
	const plain = htmlToPlainText(htmlOrText).replace(/\s+/g, " ").trim();
	if (plain.length <= maxLength) return plain;
	return `${plain.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Counts effective reading words across mixed CJK + Latin text.
 * Each CJK character counts as 1 word, and each Latin/alphanumeric token counts as 1 word.
 */
export function countEffectiveWords(htmlOrText: string): number {
	const plain = htmlToPlainText(htmlOrText).trim();
	if (!plain) return 0;

	const cjkMatches = plain.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
	const cjkCount = cjkMatches ? cjkMatches.length : 0;

	const withoutCjk = plain.replace(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ");
	const latinWords = withoutCjk.match(/[A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*/g);
	const latinCount = latinWords ? latinWords.length : 0;

	return cjkCount + latinCount;
}

/**
 * Checks whether an article title likely needs translation into the user's target language.
 */
export function needsTitleTranslation(title: string, targetLanguage = "zh-CN"): boolean {
	const trimmed = title.trim();
	if (!trimmed || trimmed.length < 4) return false;

	const cjkCount = (trimmed.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
	const latinCount = (trimmed.match(/[A-Za-z]/g) || []).length;
	const meaningful = cjkCount + latinCount;
	if (meaningful === 0) return false;

	if (/^zh/i.test(targetLanguage)) {
		// Already predominantly Chinese -> no translation needed
		if (cjkCount >= 4 && cjkCount / meaningful >= 0.25) return false;
		return latinCount >= 4;
	}

	if (/^en/i.test(targetLanguage)) {
		return cjkCount >= 2;
	}

	return true;
}

/**
 * Extracts clean text paragraphs from sanitized HTML for bilingual translation.
 */
export function extractTranslatableParagraphs(html: string, maxParagraphs = 60): string[] {
	const plain = htmlToPlainText(html);
	const rawBlocks = plain
		.split(/\n{2,}|\n/)
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter((line) => line.length >= 12);

	// Merge very short consecutive lines and cap paragraph count to keep latency/cost bounded
	const merged: string[] = [];
	for (const block of rawBlocks) {
		if (merged.length > 0 && merged[merged.length - 1].length < 80 && block.length < 160) {
			merged[merged.length - 1] = `${merged[merged.length - 1]} ${block}`;
		} else {
			merged.push(block);
		}
		if (merged.length >= maxParagraphs) break;
	}

	return merged;
}
