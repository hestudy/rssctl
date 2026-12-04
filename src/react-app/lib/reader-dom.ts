import {
	type DomDocumentLike,
	indexTranslatableBlocks,
	normalizeArticleDocument,
} from "../../shared/article-dom";

export type ReaderFontFamily = "sans" | "serif";
export type ReaderFontSize = "sm" | "md" | "lg";
export type ReaderWidth = "normal" | "wide";
export type ReaderPaperTheme = "auto" | "light" | "sepia" | "dark" | "oled";
export type ReaderLineHeight = "compact" | "normal" | "relaxed";

export interface ReaderPreferences {
	fontFamily: ReaderFontFamily;
	fontSize: ReaderFontSize;
	width: ReaderWidth;
	paperTheme: ReaderPaperTheme;
	lineHeight: ReaderLineHeight;
}

const PREFS_STORAGE_KEY = "cf-rss-reader-prefs";

const VALID_PAPER_THEMES = new Set<ReaderPaperTheme>(["auto", "light", "sepia", "dark", "oled"]);
const VALID_LINE_HEIGHTS = new Set<ReaderLineHeight>(["compact", "normal", "relaxed"]);

export const DEFAULT_READER_PREFS: ReaderPreferences = {
	fontFamily: "sans",
	fontSize: "md",
	width: "normal",
	paperTheme: "auto",
	lineHeight: "normal",
};

export function loadReaderPreferences(): ReaderPreferences {
	if (typeof window === "undefined") return DEFAULT_READER_PREFS;
	try {
		const raw = localStorage.getItem(PREFS_STORAGE_KEY);
		if (!raw) return DEFAULT_READER_PREFS;
		const parsed = JSON.parse(raw) as Partial<ReaderPreferences>;
		const paperTheme =
			parsed.paperTheme && VALID_PAPER_THEMES.has(parsed.paperTheme) ? parsed.paperTheme : "auto";
		const lineHeight =
			parsed.lineHeight && VALID_LINE_HEIGHTS.has(parsed.lineHeight) ? parsed.lineHeight : "normal";
		return {
			fontFamily: parsed.fontFamily === "serif" ? "serif" : "sans",
			fontSize: parsed.fontSize === "sm" || parsed.fontSize === "lg" ? parsed.fontSize : "md",
			width: parsed.width === "wide" ? "wide" : "normal",
			paperTheme,
			lineHeight,
		};
	} catch {
		return DEFAULT_READER_PREFS;
	}
}

export function saveReaderPreferences(prefs: ReaderPreferences): void {
	if (typeof window === "undefined") return;
	try {
		localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
	} catch {
		// ignore storage quota errors
	}
}

const ELEMENT_NODE_TYPE = 1;
const TEXT_NODE_TYPE = 3;
const PRESERVED_MEDIA_TAGS = new Set(["img", "picture", "figure", "svg", "video"]);

const TRACKER_IMAGE_PATTERNS = [
	/open\.substack\.com\/o\//i,
	/list-manage\.com\/track\/open/i,
	/mandrillapp\.com\/track\/open/i,
	/sendgrid\.net\/wf\/open/i,
	/beehiiv\.com\/.*\/open(?:\/|\?|$)/i,
	/mailgun\.[^/]+\/(?:o|open|track)\//i,
	/convertkit-mail\d?\.com/i,
	/pixel\.(?:wp|quantserve|facebook|twitter)\./i,
	/\/track\/open(?:\/|\?|$)/i,
	/1x1\.(?:gif|png|webp)(?:\?|$)/i,
	/spacer\.(?:gif|png|webp)(?:\?|$)/i,
];

/**
 * Decodes stray HTML `&amp;` entities inside URL strings (up to 2 passes for double-escaped `&amp;amp;`).
 */
export function decodeStrayHtmlEntitiesInUrl(raw: string): string {
	let out = raw.trim();
	for (let i = 0; i < 2; i++) {
		const next = out.replace(/&amp;/gi, "&");
		if (next === out) break;
		out = next;
	}
	return out;
}

/**
 * Checks whether a URL points to the internal `/api/image-proxy` endpoint (relative or absolute).
 */
export function isProxyImageUrl(rawUrl?: string | null): boolean {
	if (!rawUrl || !rawUrl.trim()) return false;
	const decoded = decodeStrayHtmlEntitiesInUrl(rawUrl);
	if (decoded.startsWith("/api/image-proxy?") || decoded === "/api/image-proxy") {
		return true;
	}
	try {
		const parsed = new URL(decoded, "https://cf-rss.local");
		return parsed.pathname === "/api/image-proxy";
	} catch {
		return false;
	}
}

function normalizeCandidateExternalUrl(raw?: string | null): string | null {
	if (!raw || !raw.trim()) return null;
	let candidate = decodeStrayHtmlEntitiesInUrl(raw);

	// Unwrap `/api/image-proxy?url=...` if present
	if (isProxyImageUrl(candidate)) {
		try {
			const parsed = new URL(candidate, "https://cf-rss.local");
			const inner = parsed.searchParams.get("url");
			if (!inner) return null;
			candidate = decodeStrayHtmlEntitiesInUrl(inner);
		} catch {
			return null;
		}
	}

	if (candidate.startsWith("//")) {
		candidate = `https:${candidate}`;
	}

	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		// Never return `/api/image-proxy` as an external original image URL
		if (parsed.pathname === "/api/image-proxy") return null;
		return parsed.toString();
	} catch {
		return null;
	}
}

/**
 * Extracts a clean external `http(s)://` image URL for direct fallback or "Open Original Image" links.
 * Prefers `data-original-src`, otherwise extracts `?url=` from `/api/image-proxy?...`, and decodes
 * up to 2 passes of stray `&amp;` entities. Never returns `/api/image-proxy`.
 */
export function extractCleanOriginalImageUrl(
	imgSrc?: string | null,
	dataOriginalSrc?: string | null,
): string | null {
	return normalizeCandidateExternalUrl(dataOriginalSrc) ?? normalizeCandidateExternalUrl(imgSrc);
}

/**
 * Detects whether an image URL (direct or proxied) points to an SVG resource.
 * Used to avoid false-positive broken detection when SVGs lack intrinsic pixel dimensions.
 */
export function isSvgImageUrl(rawUrl?: string | null): boolean {
	if (!rawUrl || !rawUrl.trim()) return false;
	const trimmed = rawUrl.trim();
	if (/^data:image\/svg\+xml/i.test(trimmed)) return true;

	const target = extractCleanOriginalImageUrl(trimmed, null) ?? decodeStrayHtmlEntitiesInUrl(trimmed);
	try {
		const parsed = new URL(target, "https://cf-rss.local");
		if (/\.svg$/i.test(parsed.pathname)) return true;
		const fmt = (parsed.searchParams.get("format") || parsed.searchParams.get("wx_fmt") || "").toLowerCase();
		if (fmt === "svg") return true;
	} catch {
		if (/\.svg(?:[?#]|$)/i.test(target)) return true;
	}
	return false;
}

/**
 * Determines whether a failed image is likely an inline emoji, tiny badge/avatar (<=48px),
 * or tracking pixel that should be silently hidden instead of showing a block error card.
 */
export function isLikelyTrackerOrTinyImage(meta: {
	src?: string | null;
	originalSrc?: string | null;
	isInline?: boolean;
	widthAttr?: string | null;
	heightAttr?: string | null;
}): boolean {
	if (meta.isInline) return true;

	const parseDim = (val?: string | null): number | null => {
		if (!val) return null;
		const m = val.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
		if (!m) return null;
		const n = Number(m[1]);
		return Number.isFinite(n) ? n : null;
	};
	const w = parseDim(meta.widthAttr);
	const h = parseDim(meta.heightAttr);
	if ((w !== null && w <= 48) || (h !== null && h <= 48)) {
		return true;
	}

	const urlsToCheck = [meta.originalSrc, meta.src].filter((u): u is string => Boolean(u && u.trim()));
	for (const u of urlsToCheck) {
		const decoded = decodeStrayHtmlEntitiesInUrl(u);
		if (TRACKER_IMAGE_PATTERNS.some((re) => re.test(decoded))) {
			return true;
		}
	}
	return false;
}

/**
 * Extracts a clean display hostname from an image URL for fallback cards.
 */
export function extractImageHost(rawUrl?: string | null): string {
	const cleaned = extractCleanOriginalImageUrl(rawUrl, null);
	if (!cleaned) return "";
	try {
		return new URL(cleaned).hostname.replace(/^www\./i, "");
	} catch {
		return "";
	}
}

/**
 * Appends a cache-busting query parameter for direct external image retries.
 * Leaves `/api/image-proxy` and non-HTTP URLs untouched so HMAC signatures are never invalidated.
 */
export function buildRetryImageUrl(url: string, attempt: number, cacheBustToken?: string | number): string {
	if (!url || isProxyImageUrl(url)) return url;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return url;
		const token = cacheBustToken !== undefined ? String(cacheBustToken) : `${attempt}_${Date.now()}`;
		parsed.searchParams.set("_cf_retry", token);
		return parsed.toString();
	} catch {
		return url;
	}
}

/**
 * Normalizes article HTML and indexes deterministic `data-t-id="bN"` blocks
 * using the exact same rules as the Worker backend. Also repairs legacy R2 HTML on the fly.
 */
export function buildNormalizedArticleHtml(
	rawHtml: string,
	articleTitle?: string | null,
	articleUrl?: string | null,
): string {
	if (!rawHtml || !rawHtml.trim()) return "";
	if (typeof DOMParser === "undefined") return rawHtml;

	try {
		const parser = new DOMParser();
		const doc = parser.parseFromString(`<!DOCTYPE html><html><body>${rawHtml}</body></html>`, "text/html");
		const domDoc = doc as unknown as DomDocumentLike;
		normalizeArticleDocument(domDoc, { articleTitle, baseUrl: articleUrl });
		indexTranslatableBlocks(domDoc);
		return doc.body?.innerHTML || rawHtml;
	} catch {
		return rawHtml;
	}
}

const SAFE_INLINE_TAGS = new Set(["a", "code", "strong", "em", "b", "i", "kbd", "br"]);

/**
 * Safely converts hydrated inline translation HTML into DOM nodes,
 * strictly whitelisting inline tags (`a`, `code`, `strong`, `em`, `kbd`, `br`) and safe hrefs.
 */
function buildSafeInlineFragment(targetDoc: Document, html: string): DocumentFragment {
	const frag = targetDoc.createDocumentFragment();
	if (typeof DOMParser === "undefined") {
		frag.appendChild(targetDoc.createTextNode(html));
		return frag;
	}

	const parsed = new DOMParser().parseFromString(`<!DOCTYPE html><html><body>${html}</body></html>`, "text/html");

	function cloneSafe(node: Node): Node | null {
		if (node.nodeType === TEXT_NODE_TYPE) {
			return targetDoc.createTextNode(node.textContent || "");
		}
		if (node.nodeType !== ELEMENT_NODE_TYPE) return null;

		const el = node as Element;
		const tag = el.tagName.toLowerCase();
		if (!SAFE_INLINE_TAGS.has(tag)) {
			// Flatten unexpected tags to their safe children
			const innerFrag = targetDoc.createDocumentFragment();
			for (const child of Array.from(el.childNodes)) {
				const cloned = cloneSafe(child);
				if (cloned) innerFrag.appendChild(cloned);
			}
			return innerFrag;
		}

		const out = targetDoc.createElement(tag);
		if (tag === "a") {
			const href = (el.getAttribute("href") || "").trim();
			if (/^https?:\/\//i.test(href) || href.startsWith("mailto:") || href.startsWith("#") || href.startsWith("/")) {
				out.setAttribute("href", href);
				out.setAttribute("target", "_blank");
				out.setAttribute("rel", "noopener noreferrer nofollow");
			}
		}

		for (const child of Array.from(el.childNodes)) {
			const cloned = cloneSafe(child);
			if (cloned) out.appendChild(cloned);
		}
		return out;
	}

	for (const child of Array.from(parsed.body.childNodes)) {
		const cloned = cloneSafe(child);
		if (cloned) frag.appendChild(cloned);
	}
	return frag;
}

function findDirectChildByClass(parent: HTMLElement, className: string): HTMLElement | null {
	for (const child of Array.from(parent.children)) {
		if (child.classList?.contains(className)) {
			return child as HTMLElement;
		}
	}
	return null;
}

function isPreservedMediaNode(node: Node): boolean {
	if (node.nodeType !== ELEMENT_NODE_TYPE) return false;
	const el = node as Element;
	const tag = el.tagName.toLowerCase();
	if (PRESERVED_MEDIA_TAGS.has(tag)) return true;
	if (el.classList?.contains("cf-rss-img-fallback")) return true;
	// Preserve pure media wrappers like <a href="..."><img ...></a> so they stay visible in translated-only mode
	if (typeof el.querySelector === "function" && el.querySelector("img, picture, figure, svg, video")) {
		const text = (el.textContent || "").replace(/[\s\u00a0\u200b]+/g, "");
		if (text.length === 0) return true;
	}
	return false;
}

/**
 * Imperatively syncs translated block HTML into `[data-t-id]` nodes inside the live article container
 * without re-mounting the container or flickering loaded images.
 * Preserves media nodes (`<img>`, `<picture>`, `<figure>`, `<svg>`, `<video>`) outside `.cf-rss-orig`
 * so switching to translated-only mode never hides images inside mixed text+image blocks.
 */
export function syncInPlaceTranslations(
	container: HTMLElement,
	blocks: Record<string, string>,
	options?: { animateNew?: boolean },
): void {
	const doc = container.ownerDocument;
	const nodes = container.querySelectorAll<HTMLElement>("[data-t-id]");

	for (const el of Array.from(nodes)) {
		const id = el.getAttribute("data-t-id");
		if (!id) continue;
		const translatedHtml = blocks[id];

		const existingTr = findDirectChildByClass(el, "cf-rss-tr");

		if (!translatedHtml) {
			if (existingTr) existingTr.remove();
			el.removeAttribute("data-has-translation");
			continue;
		}

		// Wrap non-media original children once in `.cf-rss-orig` while keeping media elements outside
		let origWrap = findDirectChildByClass(el, "cf-rss-orig");
		if (!origWrap) {
			// If a non-media inline wrapper contains both text and media descendants, hoist the media elements first
			for (const child of Array.from(el.childNodes)) {
				if (child.nodeType !== ELEMENT_NODE_TYPE) continue;
				const childEl = child as Element;
				if (childEl.classList?.contains("cf-rss-tr") || isPreservedMediaNode(childEl)) continue;
				if (typeof childEl.querySelectorAll === "function") {
					const nestedMedia = Array.from(childEl.querySelectorAll("img, picture, figure, svg, video")).filter(
						(m) => {
							// Avoid hoisting a child inside an already-captured <picture> or <figure>
							let p = m.parentNode;
							while (p && p !== childEl) {
								if (p.nodeType === ELEMENT_NODE_TYPE && PRESERVED_MEDIA_TAGS.has((p as Element).tagName.toLowerCase())) {
									return false;
								}
								p = p.parentNode;
							}
							return true;
						},
					);
					const insertRef = childEl.nextSibling;
					for (const media of nestedMedia) {
						el.insertBefore(media, insertRef);
					}
				}
			}

			origWrap = doc.createElement("span");
			origWrap.className = "cf-rss-orig";

			const toMove = Array.from(el.childNodes).filter((n) => {
				if (n.nodeType === ELEMENT_NODE_TYPE && (n as Element).classList?.contains("cf-rss-tr")) {
					return false;
				}
				if (isPreservedMediaNode(n)) {
					return false;
				}
				return true;
			});

			const firstTextOrInline = toMove[0] ?? null;
			el.insertBefore(origWrap, firstTextOrInline);
			for (const child of toMove) {
				origWrap.appendChild(child);
			}
		}

		let trNode = existingTr;
		if (!trNode) {
			trNode = doc.createElement("span");
			trNode.className = options?.animateNew ? "cf-rss-tr anim-tr-reveal" : "cf-rss-tr";
			el.insertBefore(trNode, origWrap.nextSibling);
		}

		if (trNode.dataset.renderedHtml !== translatedHtml) {
			trNode.replaceChildren(buildSafeInlineFragment(doc, translatedHtml));
			trNode.dataset.renderedHtml = translatedHtml;
		}
		el.setAttribute("data-has-translation", "true");
	}
}
