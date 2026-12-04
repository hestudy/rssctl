/**
 * Shared, runtime-agnostic DOM normalization and translatable-block indexing.
 * Works identically with `linkedom` on Cloudflare Workers and native `DOMParser` in browsers.
 */

export interface DomAttrLike {
	name: string;
	value: string;
}

export interface DomNodeLike {
	nodeType: number;
	nodeName: string;
	textContent: string | null;
	parentNode: DomNodeLike | null;
	childNodes: ArrayLike<DomNodeLike>;
	remove?: () => void;
}

export interface DomElementLike extends DomNodeLike {
	tagName: string;
	innerHTML: string;
	outerHTML?: string;
	attributes: ArrayLike<DomAttrLike>;
	children: ArrayLike<DomElementLike>;
	getAttribute(name: string): string | null;
	setAttribute(name: string, value: string): void;
	removeAttribute(name: string): void;
	hasAttribute?(name: string): boolean;
	querySelector(selector: string): DomElementLike | null;
	querySelectorAll(selector: string): ArrayLike<DomElementLike>;
	closest?(selector: string): DomElementLike | null;
	appendChild<T extends DomNodeLike>(node: T): T;
	insertBefore<T extends DomNodeLike>(newNode: T, refNode: DomNodeLike | null): T;
	removeChild<T extends DomNodeLike>(node: T): T;
	remove(): void;
}

export interface DomDocumentLike {
	body: DomElementLike | null;
	createElement(tagName: string): DomElementLike;
	createTextNode(data: string): DomNodeLike;
}

export interface NormalizeArticleOptions {
	articleTitle?: string | null;
	baseUrl?: string | null;
}

export interface BlockInlineMap {
	codes: Array<{ tag: "code" | "kbd"; text: string }>;
	links: Array<{ href: string }>;
	inlineImages?: Array<{ src: string; alt: string }>;
}

export interface TranslatableBlock {
	id: string;
	tag: string;
	plainText: string;
	taggedText: string;
	hasInlineMarkup: boolean;
	inlineMap: BlockInlineMap;
	element: DomElementLike;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

const DANGEROUS_TAGS = new Set([
	"script",
	"style",
	"object",
	"embed",
	"form",
	"input",
	"button",
	"textarea",
	"select",
	"meta",
	"link",
	"base",
	"template",
]);

const SKIP_TRANSLATION_SUBTREE_TAGS = new Set([
	"pre",
	"code",
	"script",
	"style",
	"svg",
	"math",
	"noscript",
	"template",
	"kbd",
	"samp",
	"var",
]);

const CANDIDATE_BLOCK_TAGS = new Set([
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"p",
	"li",
	"blockquote",
	"figcaption",
	"td",
	"th",
	"dt",
	"dd",
	"summary",
]);

const BLOCK_LEVEL_TAGS = new Set([
	"address",
	"article",
	"aside",
	"blockquote",
	"dd",
	"details",
	"div",
	"dl",
	"dt",
	"fieldset",
	"figcaption",
	"figure",
	"footer",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hr",
	"li",
	"main",
	"nav",
	"ol",
	"p",
	"pre",
	"section",
	"summary",
	"table",
	"ul",
]);

const MEDIA_OR_VOID_SIGNIFICANT_TAGS = new Set(["img", "video", "audio", "svg", "math", "hr", "table", "pre", "iframe"]);

const PRESENTATION_ATTRS = new Set([
	"style",
	"id",
	"align",
	"valign",
	"bgcolor",
	"color",
	"border",
	"cellpadding",
	"cellspacing",
	"size",
	"face",
	"hspace",
	"vspace",
	"clear",
	"frame",
	"rules",
	"summary",
	"role",
	"aria-hidden",
	"srcdoc",
	"formaction",
	"xmlns",
	"marginwidth",
	"marginheight",
	"leftmargin",
	"topmargin",
]);

const INLINE_IMAGE_URL_PATTERNS = [
	/twemoji/i,
	/\/emoji[s]?\//i,
	/emoji[_-]/i,
	/img\.shields\.io/i,
	/badgen\.net/i,
	/codecov\.io\/.*badge/i,
	/badge\.svg/i,
	/latex\.codecogs\.com/i,
	/wikimedia\.org\/api\/rest_v1\/media\/math/i,
	/s\.w\.org\/images\/core\/emoji/i,
	/github\.githubassets\.com\/images\/icons\/emoji/i,
];

const PLACEHOLDER_SRC_PATTERNS = [
	/^data:image\/svg\+xml/i,
	/^data:image\/gif;base64,R0lGODlhAQAB/i,
	/\/(?:[^/]*[-_])?(?:spacer|blank|pixel|transparent|placeholder|grey|gray|loading|lazyload|lazy|spinner|default[-_]?img|no[-_]?image|empty)\.(?:gif|png|jpg|jpeg|webp|svg)(\?|$)/i,
	/(?:^|\/|[-_])1x1\.(?:gif|png|webp|jpg)(\?|$)/i,
	/^(?:#|about:blank|javascript:)/i,
];

const HIGH_CONFIDENCE_LAZY_ATTRS = [
	"data-src",
	"data-original",
	"data-actualsrc",
	"data-lazy-src",
	"data-lazyload",
	"data-lazy",
	"data-orig-file",
	"data-orig-src",
	"data-large-file",
	"data-echo",
	"data-img-src",
	"data-image-src",
	"data-real-src",
	"data-realsrc",
	"data-cfsrc",
	"_src",
	"original",
	"zoomfile",
	"file",
] as const;

const FALLBACK_LAZY_ATTRS = ["data-original-src", "data-url", "data-image"] as const;

const LEGACY_LAZY_NON_DATA_ATTRS = ["_src", "original", "zoomfile", "file"] as const;

const ALLOWED_INTERNAL_CLASSES = new Set([
	"article-table-wrap",
	"article-embed-card",
	"article-embed-thumb",
	"article-inline-svg",
	"cf-task-checkbox",
	"cf-rss-li-head",
	"cf-rss-orig",
	"cf-rss-tr",
]);

const ALLOWED_DATA_ATTRS = new Set([
	"data-original-src",
	"data-inline",
	"data-t-id",
	"data-embed-url",
	"data-thumb",
	"data-align",
	"data-checked",
]);

const SAFE_SVG_STYLE_PROPS = new Set([
	"fill",
	"stroke",
	"stroke-width",
	"stroke-dasharray",
	"stroke-linecap",
	"stroke-linejoin",
	"opacity",
	"fill-opacity",
	"stroke-opacity",
	"font-size",
	"text-anchor",
	"marker-end",
	"marker-start",
	"stop-color",
	"stop-opacity",
]);

const CODE_LANG_VALUE_RE = /^[a-z0-9_.+#-]+$/i;
const CODE_LANG_CLASS_RE = /^(?:language|lang)-[a-z0-9_.+#-]+$/i;
const WRAPPER_LANG_CLASS_RE = /^(?:highlight-source|language|lang)-([a-z0-9_.+#-]+)$/i;
const SAFE_SCOPED_ID_RE = /^cf-(?:anchor|h|svg)-[a-zA-Z0-9_-]+$/;
const FOOTNOTE_ID_RE = /^(?:fn|fnref|ref|note|footnote|cite|bib)(?:[-_:.]|\d|$)/i;
const VALID_DIR_VALUES = new Set(["ltr", "rtl", "auto"]);
const VALID_BCP47_LANG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const HEADING_WRAPPER_TAGS = new Set(["div", "article", "section", "header", "main"]);

function isElement(node: DomNodeLike | null | undefined): node is DomElementLike {
	return Boolean(node && node.nodeType === ELEMENT_NODE);
}

function tagOf(el: DomElementLike): string {
	return (el.tagName || el.nodeName || "").toLowerCase();
}

function toArray<T>(list: ArrayLike<T>): T[] {
	const out: T[] = [];
	for (let i = 0; i < list.length; i++) {
		out.push(list[i]);
	}
	return out;
}

export function escapeHtmlText(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function isSafeLinkHref(href: string): boolean {
	const trimmed = href.trim();
	if (!trimmed) return false;
	return /^https?:\/\//i.test(trimmed) || trimmed.startsWith("mailto:") || trimmed.startsWith("#") || trimmed.startsWith("/");
}

function parsePixelSize(val: string | null): number | null {
	if (!val) return null;
	const match = val.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
	if (!match) return null;
	const num = Number(match[1]);
	return Number.isFinite(num) ? num : null;
}

function decodeBasicUrlEntities(raw: string): string {
	let out = raw;
	for (let i = 0; i < 2; i++) {
		const next = out
			.replace(/&amp;/gi, "&")
			.replace(/&#0*38;/g, "&")
			.replace(/&#x0*26;/gi, "&");
		if (next === out) break;
		out = next;
	}
	return out;
}

function isInternalProxyOrCidSrc(src: string | null | undefined): boolean {
	if (!src) return false;
	const trimmed = src.trim();
	return trimmed.startsWith("/api/image-proxy?") || trimmed.startsWith("/api/cid-image?");
}

function isTinyDataImagePlaceholder(src: string): boolean {
	if (!/^data:image\/(?:png|gif|webp|jpeg|jpg|bmp);base64,/i.test(src)) return false;
	// 1x1 transparent PNG/GIF/WebP base64 URIs are typically ~40-220 chars; real embedded images are much larger
	return src.length < 320;
}

function isValidLazyImageUrl(val: string | null | undefined): val is string {
	if (!val) return false;
	const trimmed = val.trim();
	if (!trimmed || trimmed.length < 2) return false;
	if (/^(?:javascript:|vbscript:|data:text\/html|mailto:|tel:)/i.test(trimmed)) return false;
	if (isPlaceholderImageSrc(trimmed)) return false;
	if (/^(?:https?:\/\/|\/\/|\/|\.\/|\.\.\/|data:image\/)/i.test(trimmed)) return true;
	// Reject boolean/numeric/flag tokens like original="true" or file="1"
	return trimmed.includes("/") || /\.(?:jpe?g|png|webp|gif|avif|svg|bmp|ico)(?:[?#]|$)/i.test(trimmed);
}

function resolveImgSrcWithBase(raw: string, baseUrl?: string | null): string {
	const decoded = decodeBasicUrlEntities(raw).trim();
	if (!decoded) return "";
	if (isInternalProxyOrCidSrc(decoded) || /^data:image\//i.test(decoded)) {
		return decoded;
	}
	const candidate = decoded.startsWith("//") ? `https:${decoded}` : decoded;
	let validBase: string | null = null;
	if (baseUrl) {
		try {
			const parsedBase = new URL(baseUrl.trim());
			if (parsedBase.protocol === "http:" || parsedBase.protocol === "https:") {
				validBase = parsedBase.toString();
			}
		} catch {
			validBase = null;
		}
	}
	if (validBase) {
		try {
			const resolved = new URL(candidate, validBase);
			if (resolved.protocol === "http:" || resolved.protocol === "https:") {
				return resolved.toString();
			}
		} catch {
			// fall through to absolute parse
		}
	}
	try {
		const abs = new URL(candidate);
		if (abs.protocol === "http:" || abs.protocol === "https:") {
			return abs.toString();
		}
	} catch {
		// leave relative path intact if no valid baseUrl was supplied
	}
	return candidate;
}

interface ParsedSrcsetCandidate {
	url: string;
	width: number | null;
	density: number | null;
	score: number;
}

function parseSrcsetCandidates(srcset: string | null): ParsedSrcsetCandidate[] {
	if (!srcset) return [];
	const input = srcset.trim();
	if (!input) return [];

	const candidates: ParsedSrcsetCandidate[] = [];
	const len = input.length;
	let pos = 0;

	const isSpace = (ch: string) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

	while (pos < len) {
		// 1. Skip leading whitespace and stray commas
		while (pos < len && (isSpace(input[pos]) || input[pos] === ",")) pos++;
		if (pos >= len) break;

		// 2. Collect URL until ASCII whitespace
		const urlStart = pos;
		while (pos < len && !isSpace(input[pos])) pos++;
		let url = input.slice(urlStart, pos);
		let descriptor = "";

		if (url.endsWith(",")) {
			// Trailing comma terminates a descriptor-less candidate
			url = url.replace(/,+$/, "");
		} else {
			// Skip whitespace before optional descriptor
			while (pos < len && isSpace(input[pos])) pos++;

			// Collect descriptor up to the next top-level comma
			const descStart = pos;
			let inParens = false;
			while (pos < len) {
				const ch = input[pos];
				if (ch === "(") {
					inParens = true;
				} else if (ch === ")" && inParens) {
					inParens = false;
				} else if (ch === "," && !inParens) {
					break;
				}
				pos++;
			}
			descriptor = input.slice(descStart, pos).trim();
			if (pos < len && input[pos] === ",") pos++;
		}

		if (!url) continue;

		// Handle rare malformed descriptor-less `url1,url2` without spaces
		if (!descriptor && /,(?=https?:\/\/|\/\/)/i.test(url)) {
			for (const part of url.split(/,(?=https?:\/\/|\/\/)/i)) {
				const cleaned = decodeBasicUrlEntities(part.trim());
				if (cleaned && !isPlaceholderImageSrc(cleaned)) {
					candidates.push({ url: cleaned, width: null, density: null, score: 1 });
				}
			}
			continue;
		}

		const cleanedUrl = decodeBasicUrlEntities(url.trim());
		if (!cleanedUrl || isPlaceholderImageSrc(cleanedUrl)) continue;

		let width: number | null = null;
		let density: number | null = null;
		let score = 1;
		const firstDescToken = descriptor.split(/\s+/)[0] || "";
		const wMatch = firstDescToken.match(/^(\d+)w$/i);
		const xMatch = firstDescToken.match(/^(\d+(?:\.\d+)?)x$/i);
		if (wMatch) {
			width = Number(wMatch[1]);
			score = width;
		} else if (xMatch) {
			density = Number(xMatch[1]);
			score = density * 1000;
		}

		candidates.push({ url: cleanedUrl, width, density, score });
	}

	return candidates;
}

function selectBestCandidate(candidates: ParsedSrcsetCandidate[]): ParsedSrcsetCandidate | null {
	if (candidates.length === 0) return null;

	const widthCandidates = candidates.filter((c): c is ParsedSrcsetCandidate & { width: number } => c.width !== null);
	if (widthCandidates.length > 0) {
		// Prefer the highest width inside the 1000w–1600w reading-column retina sweet spot
		const inIdealRange = widthCandidates
			.filter((c) => c.width >= 1000 && c.width <= 1600)
			.sort((a, b) => b.width - a.width);
		if (inIdealRange.length > 0) return inIdealRange[0];

		const aboveIdeal = widthCandidates.filter((c) => c.width > 1600).sort((a, b) => a.width - b.width);
		const belowIdeal = widthCandidates.filter((c) => c.width < 1000).sort((a, b) => b.width - a.width);

		if (aboveIdeal.length > 0) {
			// Accept moderate hi-res (<=2400w), or fall back to >=800w when only absurd 4K+ exists
			if (aboveIdeal[0].width <= 2400) return aboveIdeal[0];
			if (belowIdeal.length > 0 && belowIdeal[0].width >= 800) return belowIdeal[0];
			return aboveIdeal[0];
		}

		return belowIdeal[0];
	}

	const densityCandidates = candidates.filter(
		(c): c is ParsedSrcsetCandidate & { density: number } => c.density !== null,
	);
	if (densityCandidates.length > 0) {
		const upTo2x = densityCandidates.filter((c) => c.density <= 2).sort((a, b) => b.density - a.density);
		if (upTo2x.length > 0) return upTo2x[0];
		return densityCandidates.sort((a, b) => a.density - b.density)[0];
	}

	return [...candidates].sort((a, b) => b.score - a.score)[0];
}

/**
 * WHATWG-compliant comma-safe srcset parser.
 * Preserves URLs containing commas (Substack, Cloudinary, Cloudflare `/cdn-cgi/image/...`,
 * Beehiiv, Aliyun OSS/Qiniu transform parameters) instead of splitting naively on `,`.
 * Prefers candidates in the 1000w–1600w reading-column sweet spot and avoids absurd 4K+ downloads
 * when a solid mid-high resolution candidate is available.
 */
export function pickBestSrcFromSrcset(srcset: string | null): string | null {
	const best = selectBestCandidate(parseSrcsetCandidates(srcset));
	return best ? best.url : null;
}

export function isPlaceholderImageSrc(src: string | null): boolean {
	if (!src || !src.trim()) return true;
	const trimmed = src.trim();
	if (isTinyDataImagePlaceholder(trimmed)) return true;
	return PLACEHOLDER_SRC_PATTERNS.some((re) => re.test(trimmed));
}

function isLowResOrThumbnailUrl(src: string, srcsetCandidates?: ParsedSrcsetCandidate[]): boolean {
	const cleaned = decodeBasicUrlEntities(src).trim();
	if (!cleaned) return false;

	if (srcsetCandidates && srcsetCandidates.length > 0) {
		const matched = srcsetCandidates.find((c) => c.url === cleaned);
		if (matched && matched.width !== null && matched.width < 800) {
			return true;
		}
	}

	// Explicit small width in common CDN / CMS URL patterns (< 800px)
	const queryWidthMatch = cleaned.match(/[?&](?:w|width|resize)=(\d{2,4})(?:&|$)/i);
	if (queryWidthMatch) {
		const w = Number(queryWidthMatch[1]);
		if (w > 0 && w < 800) return true;
	}
	const pathTransformMatch = cleaned.match(/(?:\/|,)w_(\d{2,4})(?:,|\/|$)/i) || cleaned.match(/(?:\/|,)width=(\d{2,4})(?:,|\/|$)/i);
	if (pathTransformMatch) {
		const w = Number(pathTransformMatch[1]);
		if (w > 0 && w < 800) return true;
	}
	const wpDimMatch = cleaned.match(/[-_](\d{2,4})x(\d{2,4})\.(?:jpe?g|png|webp|gif|avif)(?:[?#]|$)/i);
	if (wpDimMatch) {
		const w = Number(wpDimMatch[1]);
		if (w > 0 && w < 800) return true;
	}

	if (
		/(?:^|\/)(?:thumb|thumbs|thumbnail|thumbnails|small|tiny|mini|preview|lqip)[/_-]|[-_](?:thumb|thumbnail|small|sm|xs|mini|preview)\.(?:jpe?g|png|webp|gif|avif)(?:[?#]|$)/i.test(
			cleaned,
		)
	) {
		return true;
	}

	return false;
}

function isHigherResCandidate(best: ParsedSrcsetCandidate, currentSrc: string): boolean {
	if (best.url === decodeBasicUrlEntities(currentSrc).trim()) return false;
	if (best.width !== null) return best.width >= 800;
	if (best.density !== null) return best.density >= 1.5;
	return true;
}

function hasHiddenOrTinyInlineStyle(styleRaw: string | null): boolean {
	if (!styleRaw) return false;
	const style = styleRaw.toLowerCase();
	if (/(?:^|;)\s*display\s*:\s*none\b/.test(style)) return true;
	const wMatch = style.match(/(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*(?:!important)?\s*(?:;|$)/);
	const hMatch = style.match(/(?:^|;)\s*height\s*:\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*(?:!important)?\s*(?:;|$)/);
	if (wMatch && hMatch && Number(wMatch[1]) <= 2 && Number(hMatch[1]) <= 2) {
		return true;
	}
	return false;
}

function hasHiddenNonImageInlineStyle(styleRaw: string | null): boolean {
	if (!styleRaw) return false;
	const style = styleRaw.toLowerCase();
	if (/(?:^|;)\s*display\s*:\s*none\b/.test(style)) return true;
	if (/(?:^|;)\s*visibility\s*:\s*hidden\b/.test(style)) return true;
	if (/(?:^|;)\s*mso-hide\s*:\s*all\b/.test(style)) return true;
	if (/(?:^|;)\s*font-size\s*:\s*0(?:\.0+)?(?:px|em|rem|pt|%)?\s*(?:!important)?\s*(?:;|$)/.test(style)) {
		return true;
	}
	if (
		/(?:^|;)\s*max-height\s*:\s*0(?:\.0+)?(?:px|em|rem|pt|%)?\s*(?:!important)?\s*(?:;|$)/.test(style) &&
		/(?:^|;)\s*overflow\s*:\s*hidden\b/.test(style)
	) {
		return true;
	}
	return false;
}

function hasBooleanAttr(el: DomElementLike, attrName: string): boolean {
	if (typeof el.hasAttribute === "function") {
		return el.hasAttribute(attrName);
	}
	return el.getAttribute(attrName) !== null;
}

function isInsideTag(node: DomNodeLike, targetTag: string): boolean {
	let p = node.parentNode;
	while (p && isElement(p)) {
		if (tagOf(p) === targetTag) return true;
		p = p.parentNode;
	}
	return false;
}

function collectCandidateUrlsFromImg(img: DomElementLike): Set<string> {
	const urls = new Set<string>();
	const add = (v: string | null) => {
		if (!v) return;
		const cleaned = decodeBasicUrlEntities(v).trim();
		if (cleaned && !isPlaceholderImageSrc(cleaned)) {
			urls.add(cleaned);
		}
	};
	add(img.getAttribute("src"));
	for (const attr of HIGH_CONFIDENCE_LAZY_ATTRS) add(img.getAttribute(attr));
	for (const attr of FALLBACK_LAZY_ATTRS) add(img.getAttribute(attr));
	add(pickBestSrcFromSrcset(img.getAttribute("data-srcset")));
	add(pickBestSrcFromSrcset(img.getAttribute("srcset")));
	return urls;
}

function pickBestSourceCandidateFromPicture(picture: DomElementLike): ParsedSrcsetCandidate | null {
	const sources = toArray(picture.querySelectorAll("source"));
	if (sources.length === 0) return null;
	// Prefer widely supported formats (no type / jpeg / png / webp) over avif
	const ordered = [...sources].sort((a, b) => {
		const ta = (a.getAttribute("type") || "").toLowerCase();
		const tb = (b.getAttribute("type") || "").toLowerCase();
		const rank = (t: string) => (t.includes("avif") ? 2 : t ? 1 : 0);
		return rank(ta) - rank(tb);
	});
	for (const srcEl of ordered) {
		const best = selectBestCandidate(parseSrcsetCandidates(srcEl.getAttribute("srcset") || srcEl.getAttribute("data-srcset")));
		if (best && !isPlaceholderImageSrc(best.url)) {
			return best;
		}
	}
	return null;
}

function pickBestSourceUrlFromPicture(picture: DomElementLike): string | null {
	return pickBestSourceCandidateFromPicture(picture)?.url ?? null;
}

/**
 * Promotes lazy-loading attributes on an `<img>` element into `src`,
 * and upgrades low-resolution/thumbnail `src` URLs when `srcset` provides a better candidate.
 * Returns true if `src` was updated.
 */
export function promoteLazyImageElement(img: DomElementLike): boolean {
	const currentSrc = img.getAttribute("src");
	if (isInternalProxyOrCidSrc(currentSrc)) {
		return false;
	}

	const currentIsWeak =
		isPlaceholderImageSrc(currentSrc) || (currentSrc != null && /^data:image\//i.test(currentSrc.trim()));

	let promoted = false;

	// 1. High-confidence lazy attributes win even when `src` is a spinner/LQIP/low-res URL
	for (const attr of HIGH_CONFIDENCE_LAZY_ATTRS) {
		const val = img.getAttribute(attr);
		if (isValidLazyImageUrl(val)) {
			const cleaned = decodeBasicUrlEntities(val).trim();
			if (cleaned !== (currentSrc || "").trim()) {
				img.setAttribute("src", cleaned);
				promoted = true;
			}
			// Still allow srcset upgrade if promoted URL itself is an explicit low-res thumbnail
			const effectiveSrc = img.getAttribute("src") || "";
			const srcsetRaw = img.getAttribute("data-srcset") || img.getAttribute("srcset");
			if (srcsetRaw) {
				const candidates = parseSrcsetCandidates(srcsetRaw);
				const best = selectBestCandidate(candidates);
				if (
					best &&
					isValidLazyImageUrl(best.url) &&
					isLowResOrThumbnailUrl(effectiveSrc, candidates) &&
					isHigherResCandidate(best, effectiveSrc)
				) {
					img.setAttribute("src", best.url);
					return true;
				}
			}
			return promoted;
		}
	}

	// 2. Fallback lazy attributes and srcset when `src` is missing, placeholder, or any `data:image/` URI
	if (currentIsWeak) {
		for (const attr of FALLBACK_LAZY_ATTRS) {
			const val = img.getAttribute(attr);
			if (isValidLazyImageUrl(val)) {
				img.setAttribute("src", decodeBasicUrlEntities(val).trim());
				return true;
			}
		}
		const fromDataSrcset = pickBestSrcFromSrcset(img.getAttribute("data-srcset"));
		if (fromDataSrcset && isValidLazyImageUrl(fromDataSrcset)) {
			img.setAttribute("src", fromDataSrcset);
			return true;
		}
		const fromSrcset = pickBestSrcFromSrcset(img.getAttribute("srcset"));
		if (fromSrcset && isValidLazyImageUrl(fromSrcset)) {
			img.setAttribute("src", fromSrcset);
			return true;
		}
		return false;
	}

	// 3. Upgrade low-res / thumbnail `src` (<800w or obvious thumbnail) when srcset has a higher-res candidate
	if (currentSrc) {
		for (const attr of ["data-srcset", "srcset"] as const) {
			const srcsetRaw = img.getAttribute(attr);
			if (!srcsetRaw) continue;
			const candidates = parseSrcsetCandidates(srcsetRaw);
			const best = selectBestCandidate(candidates);
			if (
				best &&
				isValidLazyImageUrl(best.url) &&
				isLowResOrThumbnailUrl(currentSrc, candidates) &&
				isHigherResCandidate(best, currentSrc)
			) {
				img.setAttribute("src", best.url);
				return true;
			}
		}
	}

	return false;
}

function extractImageDataDimensions(img: DomElementLike): { width: number; height: number } | null {
	// 1. WeChat: data-w + data-ratio
	const dataW = parsePixelSize(img.getAttribute("data-w"));
	const ratioRaw = img.getAttribute("data-ratio");
	const ratio = ratioRaw ? Number(ratioRaw.trim()) : Number.NaN;
	if (dataW !== null && dataW > 2 && Number.isFinite(ratio) && ratio > 0 && ratio <= 50) {
		const computedH = Math.round(dataW * ratio);
		if (computedH > 2 && dataW <= 8192 && computedH <= 8192) {
			return { width: Math.round(dataW), height: computedH };
		}
	}

	// 2. Zhihu: data-rawwidth + data-rawheight
	const rawW = parsePixelSize(img.getAttribute("data-rawwidth"));
	const rawH = parsePixelSize(img.getAttribute("data-rawheight"));
	if (rawW !== null && rawH !== null && rawW > 2 && rawH > 2 && rawW <= 8192 && rawH <= 8192) {
		return { width: Math.round(rawW), height: Math.round(rawH) };
	}

	// 3. Generic: data-width + data-height
	const dW = parsePixelSize(img.getAttribute("data-width"));
	const dH = parsePixelSize(img.getAttribute("data-height"));
	if (dW !== null && dH !== null && dW > 2 && dH > 2 && dW <= 8192 && dH <= 8192) {
		return { width: Math.round(dW), height: Math.round(dH) };
	}

	return null;
}

function unwrapElement(el: DomElementLike): void {
	const parent = el.parentNode;
	if (!parent || !isElement(parent)) return;
	const children = toArray(el.childNodes);
	for (const child of children) {
		parent.insertBefore(child, el);
	}
	el.remove();
}

function describeEmbedUrl(rawUrl: string): string {
	try {
		const u = new URL(rawUrl);
		const host = u.hostname.replace(/^www\./, "").toLowerCase();
		if (host.includes("youtube.com") || host.includes("youtu.be") || host.includes("youtube-nocookie.com")) {
			return "YouTube 嵌入视频";
		}
		if (host.includes("bilibili.com")) return "Bilibili 嵌入视频";
		if (host.includes("vimeo.com")) return "Vimeo 嵌入视频";
		if (host.includes("codepen.io")) return "CodePen 代码示例";
		if (host.includes("codesandbox.io")) return "CodeSandbox 在线示例";
		if (host.includes("twitter.com") || host.includes("x.com")) return "X / Twitter 嵌入内容";
		if (host.includes("spotify.com")) return "Spotify 嵌入音频";
		if (host.includes("loom.com")) return "Loom 演示视频";
		if (host.includes("figma.com")) return "Figma 设计稿";
		return `外部嵌入内容 (${host})`;
	} catch {
		return "外部嵌入内容";
	}
}

interface NormalizedEmbedInfo {
	targetUrl: string;
	label: string;
	thumbUrl: string | null;
	altText: string;
}

function normalizeEmbedInfo(rawUrl: string, iframeTitle?: string | null): NormalizedEmbedInfo {
	let targetUrl = rawUrl;
	let thumbUrl: string | null = null;

	try {
		const u = new URL(rawUrl);
		const host = u.hostname.replace(/^www\./, "").toLowerCase();

		if (host === "youtube.com" || host === "youtube-nocookie.com" || host === "m.youtube.com") {
			const embedMatch = u.pathname.match(/^\/embed\/([A-Za-z0-9_-]{6,20})/);
			const watchId = u.pathname === "/watch" ? u.searchParams.get("v") : null;
			const videoId = embedMatch?.[1] || (watchId && /^[A-Za-z0-9_-]{6,20}$/.test(watchId) ? watchId : null);
			if (videoId) {
				targetUrl = `https://www.youtube.com/watch?v=${videoId}`;
				thumbUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
			}
		} else if (host === "youtu.be") {
			const idMatch = u.pathname.match(/^\/([A-Za-z0-9_-]{6,20})/);
			if (idMatch?.[1]) {
				targetUrl = `https://www.youtube.com/watch?v=${idMatch[1]}`;
				thumbUrl = `https://i.ytimg.com/vi/${idMatch[1]}/hqdefault.jpg`;
			}
		} else if (host === "player.bilibili.com" || host.endsWith(".bilibili.com")) {
			const bvid = (u.searchParams.get("bvid") || "").trim();
			const aid = (u.searchParams.get("aid") || "").trim();
			if (/^BV[A-Za-z0-9]+$/i.test(bvid)) {
				targetUrl = `https://www.bilibili.com/video/${bvid}`;
			} else if (/^\d+$/.test(aid)) {
				targetUrl = `https://www.bilibili.com/video/av${aid}`;
			}
		}
	} catch {
		// Keep original rawUrl on malformed URL
	}

	const platformLabel = describeEmbedUrl(targetUrl);
	const cleanTitle = (iframeTitle || "").replace(/\s+/g, " ").trim();
	const isUsefulTitle = cleanTitle.length >= 2 && !/^(?:iframe|embed|player|video|youtube video player)$/i.test(cleanTitle);
	const label = isUsefulTitle ? `↗ ${cleanTitle} · ${platformLabel}` : `↗ 打开${platformLabel}`;
	const altText = isUsefulTitle ? cleanTitle : platformLabel;

	return { targetUrl, label, thumbUrl, altText };
}

function hasClass(el: DomElementLike, className: string): boolean {
	const cls = el.getAttribute("class") || "";
	return cls.split(/\s+/).includes(className);
}

function normalizeComparableTitle(str: string): string {
	return str
		.toLowerCase()
		.replace(/[\s\p{P}\p{S}]+/gu, "")
		.trim();
}

function isLineNumberText(text: string): boolean {
	const lines = text
		.trim()
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (lines.length < 2) return false;
	return lines.every((l) => /^\d+$/.test(l));
}

function getDirectTableRows(table: DomElementLike): DomElementLike[] {
	return toArray(table.querySelectorAll("tr")).filter((tr) => {
		let p = tr.parentNode;
		while (p && isElement(p)) {
			const pt = tagOf(p);
			if (pt === "table") return p === table;
			p = p.parentNode;
		}
		return false;
	});
}

function getDirectRowCells(tr: DomElementLike): DomElementLike[] {
	return toArray(tr.children).filter((c) => {
		const t = tagOf(c);
		return t === "td" || t === "th";
	});
}

function extractLanguageFromElement(el: DomElementLike | null | undefined): string | null {
	if (!el) return null;
	for (const attrName of ["data-lang", "data-language"] as const) {
		const raw = (el.getAttribute(attrName) || "").trim();
		if (raw && CODE_LANG_VALUE_RE.test(raw)) {
			return raw.toLowerCase();
		}
	}
	const cls = el.getAttribute("class") || "";
	for (const token of cls.split(/\s+/)) {
		const m = token.match(WRAPPER_LANG_CLASS_RE);
		if (m?.[1]) return m[1].toLowerCase();
	}
	return null;
}

function tryCollapseCodeHighlightTable(doc: DomDocumentLike, table: DomElementLike): boolean {
	if (!table.parentNode || !isElement(table.parentNode)) return false;

	const directRows = getDirectTableRows(table);
	if (directRows.length === 0) return false;

	// Pattern 1: 1-2 row side-by-side line-number + <pre> code table (e.g. Rouge/Pygments/Hexo)
	const pres = toArray(table.querySelectorAll("pre"));
	if (pres.length > 0 && directRows.length <= 2) {
		const firstRowCells = getDirectRowCells(directRows[0]);
		if (firstRowCells.length === 2) {
			const [cellA, cellB] = firstRowCells;
			const textA = cellA.textContent || "";
			const textB = cellB.textContent || "";
			const preB = cellB.querySelector("pre");
			const preA = cellA.querySelector("pre");

			let codePre: DomElementLike | null = null;
			if (isLineNumberText(textA) && preB) {
				codePre = preB;
			} else if (isLineNumberText(textB) && preA) {
				codePre = preA;
			}

			if (codePre) {
				table.parentNode.insertBefore(codePre, table);
				table.remove();
				return true;
			}
		}
	}

	// Pattern 2: Multi-row (>= 2 rows) line-by-line code table (`<tr><td>1</td><td>code</td></tr>`)
	// Never collapse tables with header cells or nested tables.
	if (directRows.length >= 2 && !table.querySelector("table")) {
		const hasHeaderCell = directRows.some((tr) => getDirectRowCells(tr).some((c) => tagOf(c) === "th"));
		if (hasHeaderCell) return false;

		let expectedLineNum: number | null = null;
		const codeLines: string[] = [];
		let hasExplicitCodeSignal = false;
		let detectedLang: string | null = extractLanguageFromElement(table);
		if (!detectedLang && isElement(table.parentNode)) {
			detectedLang = extractLanguageFromElement(table.parentNode);
		}

		// Check class hints on table or parent
		const tableAndParentClasses = `${table.getAttribute("class") || ""} ${
			isElement(table.parentNode) ? table.parentNode.getAttribute("class") || "" : ""
		}`.toLowerCase();
		if (/\b(?:highlight|code|blob-wrapper|linenos|sourcecode|hljs|rouge|prism|js-file-line-container)\b/.test(tableAndParentClasses)) {
			hasExplicitCodeSignal = true;
		}

		let codeSyntaxLineCount = 0;
		let nonEmptyCodeLines = 0;

		for (const tr of directRows) {
			const cells = getDirectRowCells(tr);
			if (cells.length !== 2) return false;

			const [numCell, codeCell] = cells;
			const lineNumRaw = (numCell.textContent || "").trim() || (numCell.getAttribute("data-line-number") || "").trim();
			if (!/^\d+$/.test(lineNumRaw)) return false;

			const lineNum = Number.parseInt(lineNumRaw, 10);
			if (expectedLineNum === null) {
				expectedLineNum = lineNum;
			} else if (lineNum !== expectedLineNum) {
				return false;
			}
			expectedLineNum++;

			const cellClasses = `${numCell.getAttribute("class") || ""} ${codeCell.getAttribute("class") || ""}`.toLowerCase();
			if (
				numCell.getAttribute("data-line-number") !== null ||
				/\b(?:blob-num|blob-code|hljs-ln|line-num|line-number|code|gutter)\b/.test(cellClasses)
			) {
				hasExplicitCodeSignal = true;
			}

			if (!detectedLang) {
				detectedLang = extractLanguageFromElement(codeCell) || extractLanguageFromElement(codeCell.querySelector("code, pre"));
			}
			if (codeCell.querySelector("code, pre")) {
				hasExplicitCodeSignal = true;
			} else if (codeCell.querySelector("span[class]")) {
				const spanCls = toArray(codeCell.querySelectorAll("span[class]"))
					.map((s) => s.getAttribute("class") || "")
					.join(" ");
				if (/\b(?:hljs-|pl-|token\b|kd\b|kt\b|nb\b|nf\b|s1\b|s2\b|c1\b|cm\b|mi\b|o\b|p\b|n\b|k\b)/.test(spanCls)) {
					hasExplicitCodeSignal = true;
				}
			}

			const rawLine = (codeCell.textContent || "").replace(/\r?\n$/, "");
			codeLines.push(rawLine);
			if (rawLine.trim().length > 0) {
				nonEmptyCodeLines++;
				if (/^(?:[ \t]{2,})/.test(rawLine) || /[{}();=<>[\]]/.test(rawLine) || /^(?:import|export|const|let|var|def|fn|func|class|return|if|for|while|#include|package|SELECT|FROM)\b/.test(rawLine.trim())) {
					codeSyntaxLineCount++;
				}
			}
		}

		// Require either explicit code-table markup/classes or strong code syntax heuristics
		// so numbered ranking tables (e.g. `1 | Rust`, `2 | Go`) are never falsely collapsed.
		const looksLikeCodeLines =
			nonEmptyCodeLines > 0 && (codeSyntaxLineCount / nonEmptyCodeLines >= 0.4 || (directRows.length >= 3 && codeSyntaxLineCount >= 2));

		if (!hasExplicitCodeSignal && !looksLikeCodeLines) {
			return false;
		}

		const pre = doc.createElement("pre");
		const code = doc.createElement("code");
		if (detectedLang) {
			code.setAttribute("class", `language-${detectedLang}`);
		}
		code.textContent = codeLines.join("\n");
		pre.appendChild(code);
		table.parentNode.insertBefore(pre, table);
		table.remove();
		return true;
	}

	return false;
}

function isImageOrLinkOnlyCell(cell: DomElementLike): boolean {
	const hasMediaOrLink = Boolean(cell.querySelector("img, svg, a"));
	if (!hasMediaOrLink) return false;

	function collectNonLinkText(node: DomNodeLike): string {
		if (node.nodeType === TEXT_NODE) return node.textContent || "";
		if (!isElement(node)) return "";
		const t = tagOf(node);
		if (t === "a" || t === "img" || t === "svg") return "";
		return toArray(node.childNodes).map(collectNonLinkText).join("");
	}

	const outsideText = collectNonLinkText(cell)
		.replace(/[\s\u00a0\u200b\u200c\u200d\ufeff|·•/\\\-–—]+/g, "")
		.trim();
	return outsideText.length === 0;
}

function isLayoutTable(table: DomElementLike): boolean {
	const role = (table.getAttribute("role") || "").toLowerCase();
	if (role === "presentation" || role === "none") return true;

	// Nested table is almost always email/newsletter layout scaffolding
	if (table.querySelector("table")) return true;

	const directRows = getDirectTableRows(table);
	if (directRows.length === 0) return true;

	let hasHeaderCells = false;
	let maxCols = 0;
	let nonEmptyRows = 0;
	let multiCellDataRows = 0;
	const nonEmptyCellsAll: DomElementLike[] = [];

	for (const tr of directRows) {
		const cells = getDirectRowCells(tr);
		if (cells.length > maxCols) maxCols = cells.length;
		for (const c of cells) {
			if (tagOf(c) === "th") hasHeaderCells = true;
		}
		const nonEmptyCells = cells.filter((c) => (c.textContent || "").trim().length > 0 || c.querySelector("img, svg, pre"));
		if (nonEmptyCells.length > 0) {
			nonEmptyRows++;
			nonEmptyCellsAll.push(...nonEmptyCells);
		}
		if (nonEmptyCells.length >= 2) multiCellDataRows++;
	}

	if (nonEmptyRows === 0) return true;
	if (maxCols <= 1) return true;

	if (!hasHeaderCells) {
		// Single-row tables without <th> are layout/header/social bars, not data tables
		if (directRows.length === 1 || nonEmptyRows <= 1) return true;

		// Only 1 non-empty cell per row despite multiple spacer columns
		if (multiCellDataRows === 0) return true;

		// Image/link-only nav/social icon tables without <th>
		if (nonEmptyCellsAll.length > 0 && nonEmptyCellsAll.every((cell) => isImageOrLinkOnlyCell(cell))) {
			return true;
		}

		// Contains rich article block structure inside cells -> layout wrapper
		if (table.querySelector("h1, h2, h3, h4, h5, h6, blockquote, article, section, figure, pre")) {
			return true;
		}

		for (const cell of nonEmptyCellsAll) {
			if (cell.querySelectorAll("p").length >= 2) return true;
			if ((cell.textContent || "").trim().length > 320) return true;
		}
	}

	return false;
}

function unwrapLayoutTable(doc: DomDocumentLike, table: DomElementLike): void {
	const parent = table.parentNode;
	if (!parent || !isElement(parent)) return;

	// Only iterate direct tr > td, th owned by THIS table so inner `.article-table-wrap` real data tables are NEVER gutted
	const directRows = getDirectTableRows(table);
	for (const tr of directRows) {
		const cells = getDirectRowCells(tr);
		for (const cell of cells) {
			const children = toArray(cell.childNodes).filter((node) => {
				if (node.nodeType === TEXT_NODE) return (node.textContent || "").trim().length > 0;
				return isElement(node);
			});
			if (children.length === 0) continue;

			const hasBlockChild = children.some((node) => isElement(node) && BLOCK_LEVEL_TAGS.has(tagOf(node)));
			if (hasBlockChild) {
				// Move all child nodes out preserving order
				for (const child of toArray(cell.childNodes)) {
					parent.insertBefore(child, table);
				}
			} else {
				// Pure inline cell content -> wrap in a <p> so adjacent table rows don't mash together
				const p = doc.createElement("p");
				for (const child of toArray(cell.childNodes)) {
					p.appendChild(child);
				}
				parent.insertBefore(p, table);
			}
		}
	}
	table.remove();
}

function hasBlockElementChild(el: DomElementLike): boolean {
	for (const child of toArray(el.children)) {
		if (BLOCK_LEVEL_TAGS.has(tagOf(child))) return true;
	}
	return false;
}

function splitDoubleBrIntoParagraphs(doc: DomDocumentLike, container: DomElementLike): void {
	const parent = container.parentNode;
	if (!parent || !isElement(parent)) return;
	if (isInsideTag(container, "pre")) return;
	if (hasBlockElementChild(container)) return;

	const nodes = toArray(container.childNodes);
	const groups: DomNodeLike[][] = [[]];
	let consecutiveBr = 0;

	for (const node of nodes) {
		if (isElement(node) && tagOf(node) === "br") {
			consecutiveBr++;
			if (consecutiveBr === 2) {
				// Pop the first <br> we tentatively pushed into current group
				const current = groups[groups.length - 1];
				const lastNode = current[current.length - 1];
				if (isElement(lastNode) && tagOf(lastNode) === "br") {
					current.pop();
				}
				groups.push([]);
			} else if (consecutiveBr === 1) {
				groups[groups.length - 1].push(node);
			}
			// 3+ consecutive <br> are collapsed silently
		} else if (node.nodeType === TEXT_NODE && !(node.textContent || "").trim()) {
			if (consecutiveBr === 0) {
				groups[groups.length - 1].push(node);
			}
		} else {
			consecutiveBr = 0;
			groups[groups.length - 1].push(node);
		}
	}

	if (groups.length <= 1) return;

	let insertedAny = false;
	for (const group of groups) {
		const meaningful = group.some((n) =>
			n.nodeType === TEXT_NODE ? (n.textContent || "").trim().length > 0 : isElement(n) && tagOf(n) !== "br",
		);
		if (!meaningful) continue;
		const p = doc.createElement("p");
		for (const n of group) {
			p.appendChild(n);
		}
		parent.insertBefore(p, container);
		insertedAny = true;
	}

	if (insertedAny) {
		container.remove();
	}
}

function trimEdgeBreaks(el: DomElementLike): void {
	if (isInsideTag(el, "pre")) return;
	const children = toArray(el.childNodes);
	for (const child of children) {
		if (child.nodeType === TEXT_NODE && !(child.textContent || "").trim()) continue;
		if (isElement(child) && tagOf(child) === "br") {
			child.remove();
			continue;
		}
		break;
	}
	const reversed = toArray(el.childNodes).reverse();
	for (const child of reversed) {
		if (child.nodeType === TEXT_NODE && !(child.textContent || "").trim()) continue;
		if (isElement(child) && tagOf(child) === "br") {
			child.remove();
			continue;
		}
		break;
	}
}

function isEmptySemanticContainer(el: DomElementLike): boolean {
	const tag = tagOf(el);
	if (
		!["p", "div", "span", "section", "header", "footer", "aside", "figure", "figcaption", "blockquote", "li"].includes(
			tag,
		)
	) {
		return false;
	}
	if (isInsideTag(el, "pre")) return false;
	if (hasClass(el, "article-embed-card") || hasClass(el, "article-table-wrap") || hasClass(el, "cf-task-checkbox")) {
		return false;
	}
	const text = (el.textContent || "").replace(/[\s\u00a0\u200b\u200c\u200d\ufeff\u034f\u00ad]+/g, "");
	if (text.length > 0) return false;
	for (const desc of toArray(el.querySelectorAll("*"))) {
		if (MEDIA_OR_VOID_SIGNIFICANT_TAGS.has(tagOf(desc)) || hasClass(desc, "cf-task-checkbox")) return false;
	}
	return true;
}

function isSafeSvgPresentationValue(prop: string, val: string): boolean {
	const trimmed = val.trim();
	if (!trimmed || trimmed.length > 160) return false;
	if (/(?:javascript|vbscript|expression|behavior|data:)/i.test(trimmed)) return false;
	if (/url\s*\(/i.test(trimmed)) {
		// Only allow local fragment references `url(#...)`
		return /^url\(\s*['"]?#[a-zA-Z0-9_.:-]+['"]?\s*\)$/i.test(trimmed);
	}
	// Restrict to safe CSS color/numeric/keyword characters
	return /^[a-zA-Z0-9#(),.%\s_+-]+$/.test(trimmed) && SAFE_SVG_STYLE_PROPS.has(prop);
}

function normalizeDiagramSvg(svg: DomElementLike, svgIndex: number): void {
	const allSvgNodes = [svg, ...toArray(svg.querySelectorAll("*"))];

	// 1. Extract safe presentation properties from inline `style` into attributes BEFORE `style` is stripped
	for (const node of allSvgNodes) {
		const styleRaw = node.getAttribute("style");
		if (!styleRaw) continue;
		for (const decl of styleRaw.split(";")) {
			const colonIdx = decl.indexOf(":");
			if (colonIdx === -1) continue;
			const prop = decl.slice(0, colonIdx).trim().toLowerCase();
			if (!SAFE_SVG_STYLE_PROPS.has(prop)) continue;
			const val = decl
				.slice(colonIdx + 1)
				.replace(/\s*!important\s*$/i, "")
				.trim();
			if (isSafeSvgPresentationValue(prop, val)) {
				node.setAttribute(prop, val);
			}
		}
	}

	// 2. Scope-prefix internal `id` attributes and rewrite matching `url(#...)`, `href="#..."`, `xlink:href="#..."`
	const idMap = new Map<string, string>();
	const usedIds = new Set<string>();
	for (const node of allSvgNodes) {
		const rawId = (node.getAttribute("id") || "").trim();
		if (!rawId) continue;
		if (/^cf-svg-\d+-[a-zA-Z0-9_-]+$/.test(rawId)) {
			// Already scoped on a previous pass (idempotent)
			idMap.set(rawId, rawId);
			usedIds.add(rawId);
			continue;
		}
		const safeBase = rawId.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-{2,}/g, "-").replace(/^-|-$/g, "");
		if (!safeBase) continue;
		let scoped = `cf-svg-${svgIndex}-${safeBase}`;
		let suffix = 2;
		while (usedIds.has(scoped)) {
			scoped = `cf-svg-${svgIndex}-${safeBase}-${suffix++}`;
		}
		usedIds.add(scoped);
		idMap.set(rawId, scoped);
		node.setAttribute("id", scoped);
	}

	if (idMap.size === 0) return;

	for (const node of allSvgNodes) {
		for (const attr of toArray(node.attributes)) {
			const lower = attr.name.toLowerCase();
			const val = attr.value;
			if (!val) continue;

			if ((lower === "href" || lower === "xlink:href") && val.trim().startsWith("#")) {
				const refId = val.trim().slice(1);
				const mapped = idMap.get(refId);
				if (mapped && mapped !== refId) {
					node.setAttribute(attr.name, `#${mapped}`);
				}
				continue;
			}

			if (val.includes("url(")) {
				const replaced = val.replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/gi, (full, _q, refId: string) => {
					const mapped = idMap.get(refId);
					return mapped ? `url(#${mapped})` : full;
				});
				if (replaced !== val) {
					node.setAttribute(attr.name, replaced);
				}
			}
		}
	}
}

function cleanMathContainer(container: DomElementLike): void {
	if (!container.parentNode || !isElement(container.parentNode)) return;
	const math = container.querySelector("math");
	if (!math) return;

	// Remove TeX / XML annotations so raw LaTeX doesn't render alongside MathML
	for (const desc of toArray(math.querySelectorAll("*"))) {
		const dt = tagOf(desc);
		if (dt === "annotation" || dt === "annotation-xml") {
			desc.remove();
		}
	}

	const isDisplay =
		hasClass(container, "katex-display") ||
		hasClass(container, "MathJax_Display") ||
		(isElement(container.parentNode) &&
			(hasClass(container.parentNode, "katex-display") || hasClass(container.parentNode, "MathJax_Display")));
	if (isDisplay && !math.getAttribute("display")) {
		math.setAttribute("display", "block");
	}

	// Remove duplicate visual layers (.katex-html, MathJax preview/chtml spans) and keep clean <math>
	container.parentNode.insertBefore(math, container);
	container.remove();
}

function hoistCodeBlockLanguages(doc: DomDocumentLike, body: DomElementLike): void {
	for (const pre of toArray(body.querySelectorAll("pre"))) {
		let code = pre.querySelector("code");
		let lang =
			extractLanguageFromElement(code) ||
			extractLanguageFromElement(pre);

		if (!lang) {
			let ancestor = pre.parentNode;
			let depth = 0;
			while (ancestor && isElement(ancestor) && ancestor !== body && depth < 3) {
				const at = tagOf(ancestor);
				if (at === "div" || at === "figure" || at === "section") {
					const found = extractLanguageFromElement(ancestor);
					if (found) {
						lang = found;
						break;
					}
				}
				ancestor = ancestor.parentNode;
				depth++;
			}
		}

		if (!lang) continue;

		if (!code) {
			// Wrap bare `<pre>` children in `<code>` so hoisted `language-*` lives cleanly on `<code>`
			code = doc.createElement("code");
			for (const child of toArray(pre.childNodes)) {
				code.appendChild(child);
			}
			pre.appendChild(code);
		}

		const existingClasses = (code.getAttribute("class") || "").split(/\s+/).filter(Boolean);
		if (!existingClasses.some((c) => CODE_LANG_CLASS_RE.test(c))) {
			existingClasses.push(`language-${lang}`);
			code.setAttribute("class", existingClasses.join(" "));
		}
	}
}

function normalizeTableCellAlignments(body: DomElementLike): void {
	for (const cell of toArray(body.querySelectorAll("td, th"))) {
		let alignment: "left" | "center" | "right" | null = null;

		const existingDataAlign = (cell.getAttribute("data-align") || "").trim().toLowerCase();
		if (existingDataAlign === "left" || existingDataAlign === "center" || existingDataAlign === "right") {
			alignment = existingDataAlign;
		}

		const alignAttr = (cell.getAttribute("align") || "").trim().toLowerCase();
		if (alignAttr === "left" || alignAttr === "center" || alignAttr === "right") {
			alignment = alignAttr;
		}

		const styleRaw = cell.getAttribute("style");
		if (styleRaw) {
			const match = styleRaw.match(/(?:^|;)\s*text-align\s*:\s*(left|center|right)\b/i);
			if (match?.[1]) {
				const normalized = match[1].toLowerCase();
				if (normalized === "left" || normalized === "center" || normalized === "right") {
					alignment = normalized;
				}
			}
		}

		if (alignment) {
			cell.setAttribute("data-align", alignment);
		}
	}
}

function safeDecodeFragment(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

function preserveFootnotesAndAnchors(body: DomElementLike): void {
	const referencedIds = new Set<string>();
	const anchors = toArray(body.querySelectorAll("a"));

	for (const a of anchors) {
		const href = (a.getAttribute("href") || "").trim();
		if (href.startsWith("#") && href.length > 1) {
			const rawFrag = href.slice(1).trim();
			if (rawFrag) {
				referencedIds.add(rawFrag);
				const decoded = safeDecodeFragment(rawFrag);
				if (decoded) referencedIds.add(decoded);
			}
		}
	}

	const idMap = new Map<string, string>();
	const usedAnchorIds = new Set<string>();

	for (const el of toArray(body.querySelectorAll("[id]"))) {
		if (tagOf(el) === "svg" || isInsideTag(el, "svg")) continue;
		const rawId = (el.getAttribute("id") || "").trim();
		if (!rawId) continue;

		if (/^cf-anchor-[a-zA-Z0-9_-]+$/.test(rawId)) {
			idMap.set(rawId, rawId);
			usedAnchorIds.add(rawId);
			continue;
		}
		if (/^cf-(?:h|svg)-[a-zA-Z0-9_-]+$/.test(rawId)) {
			continue;
		}

		if (!referencedIds.has(rawId) && !FOOTNOTE_ID_RE.test(rawId)) {
			continue;
		}

		const safeBase = rawId.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-{2,}/g, "-").replace(/^-|-$/g, "");
		if (!safeBase) continue;

		let scopedId = `cf-anchor-${safeBase}`;
		let suffix = 2;
		while (usedAnchorIds.has(scopedId)) {
			scopedId = `cf-anchor-${safeBase}-${suffix++}`;
		}
		usedAnchorIds.add(scopedId);
		idMap.set(rawId, scopedId);
		el.setAttribute("id", scopedId);
	}

	for (const a of anchors) {
		const href = (a.getAttribute("href") || "").trim();
		if (!href) continue;

		if (href.startsWith("#")) {
			const rawFrag = href.slice(1).trim();
			const decodedFrag = safeDecodeFragment(rawFrag);
			const mapped = idMap.get(rawFrag) || idMap.get(decodedFrag);
			if (mapped) {
				a.setAttribute("href", `#${mapped}`);
			} else if (SAFE_SCOPED_ID_RE.test(rawFrag)) {
				a.setAttribute("href", `#${rawFrag}`);
			}
			// Never open in-page anchors in a new tab
			a.removeAttribute("target");
			a.removeAttribute("rel");
		} else if (/^mailto:/i.test(href)) {
			// Keep mailto: links intact without target="_blank"
			a.removeAttribute("target");
			a.removeAttribute("rel");
		}
	}
}

function findLeadingDuplicateHeading(body: DomElementLike): DomElementLike | null {
	let current: DomElementLike = body;
	for (let depth = 0; depth < 8; depth++) {
		const childNodes = toArray(current.childNodes);
		let firstMeaningful: DomElementLike | null = null;
		for (const node of childNodes) {
			if (node.nodeType === TEXT_NODE) {
				if ((node.textContent || "").trim().length > 0) {
					return null;
				}
				continue;
			}
			if (isElement(node)) {
				const meaningful =
					(node.textContent || "").trim().length > 0 ||
					Boolean(node.querySelector("img, svg, pre, table, math"));
				if (meaningful) {
					firstMeaningful = node;
					break;
				}
			}
		}

		if (!firstMeaningful) return null;
		const tag = tagOf(firstMeaningful);
		if (tag === "h1" || tag === "h2") {
			return firstMeaningful;
		}
		if (HEADING_WRAPPER_TAGS.has(tag)) {
			current = firstMeaningful;
			continue;
		}
		return null;
	}
	return null;
}

/**
 * Normalizes article DOM in-place so messy RSS / Newsletter / scraped HTML renders
 * with consistent editorial typography. Safe to run idempotently on both backend and frontend.
 */
export function normalizeArticleDocument(
	doc: DomDocumentLike,
	optionsOrTitle?: NormalizeArticleOptions | string | null,
	baseUrlArg?: string | null,
): void {
	const options: NormalizeArticleOptions =
		typeof optionsOrTitle === "string" || optionsOrTitle == null
			? { articleTitle: optionsOrTitle ?? null, baseUrl: baseUrlArg ?? null }
			: {
					articleTitle: optionsOrTitle.articleTitle ?? null,
					baseUrl: optionsOrTitle.baseUrl ?? baseUrlArg ?? null,
				};

	const body = doc.body;
	if (!body) return;

	// 1. Rescue images/pictures hidden inside <noscript> (Medium / WordPress / Substack / Zhihu)
	//    Deduplicate against immediately adjacent placeholder or duplicate sibling <img>/<picture>.
	for (const noscript of toArray(body.querySelectorAll("noscript"))) {
		const parent = noscript.parentNode;
		if (parent && isElement(parent)) {
			const pictures = toArray(noscript.querySelectorAll("picture"));
			const imgsInPictures = new Set<DomElementLike>();
			for (const pic of pictures) {
				for (const img of toArray(pic.querySelectorAll("img"))) {
					imgsInPictures.add(img);
				}
			}
			const looseImgs = toArray(noscript.querySelectorAll("img")).filter((img) => !imgsInPictures.has(img));
			const rescueNodes: DomElementLike[] = [...pictures, ...looseImgs];

			if (rescueNodes.length > 0) {
				const siblings = toArray(parent.children);
				const idx = siblings.indexOf(noscript);
				const adjacentSiblings = [idx > 0 ? siblings[idx - 1] : null, idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null].filter(
					(s): s is DomElementLike => Boolean(s && (tagOf(s) === "img" || tagOf(s) === "picture")),
				);

				const rescueUrls = new Set<string>();
				for (const node of rescueNodes) {
					const imgs = tagOf(node) === "img" ? [node] : toArray(node.querySelectorAll("img"));
					for (const img of imgs) {
						for (const u of collectCandidateUrlsFromImg(img)) rescueUrls.add(u);
					}
					if (tagOf(node) === "picture") {
						const best = pickBestSourceUrlFromPicture(node);
						if (best) rescueUrls.add(best);
					}
				}

				let duplicateOfAdjacent = false;
				for (const sib of adjacentSiblings) {
					const sibImg = tagOf(sib) === "img" ? sib : sib.querySelector("img");
					if (!sibImg) continue;
					const sibUrls = collectCandidateUrlsFromImg(sibImg);
					if (sibUrls.size === 0) {
						// Adjacent sibling is purely a dead placeholder with no valid lazy URL -> replace it
						sib.remove();
					} else {
						for (const u of sibUrls) {
							if (rescueUrls.has(u)) {
								duplicateOfAdjacent = true;
								break;
							}
						}
					}
				}

				if (!duplicateOfAdjacent) {
					for (const node of rescueNodes) {
						parent.insertBefore(node, noscript);
					}
				}
			}
		}
		noscript.remove();
	}

	// 1.5 Convert Markdown task list checkboxes (<input type="checkbox"> inside <li>) BEFORE removing <input>
	for (const input of toArray(body.querySelectorAll("input"))) {
		const type = (input.getAttribute("type") || "").trim().toLowerCase();
		if (type === "checkbox" && isInsideTag(input, "li") && input.parentNode && isElement(input.parentNode)) {
			const checkedAttr = input.getAttribute("checked");
			const isChecked =
				checkedAttr !== null && checkedAttr.trim().toLowerCase() !== "false";
			const badge = doc.createElement("span");
			badge.setAttribute("class", "cf-task-checkbox");
			badge.setAttribute("data-checked", isChecked ? "true" : "false");
			badge.setAttribute("aria-label", isChecked ? "已完成" : "未完成");
			input.parentNode.insertBefore(badge, input);
			input.remove();
		}
	}

	// 2. Remove dangerous tags
	for (const el of toArray(body.querySelectorAll("*"))) {
		if (DANGEROUS_TAGS.has(tagOf(el))) {
			el.remove();
		}
	}

	// 2.5 Clean KaTeX / MathJax containers BEFORE stripping classes/styles/aria-hidden:
	//     Keep clean <math> and remove duplicate visual layers (.katex-html) and TeX <annotation>s.
	for (const el of toArray(body.querySelectorAll("*"))) {
		if (!el.parentNode) continue;
		const tag = tagOf(el);
		if (
			hasClass(el, "katex-display") ||
			hasClass(el, "katex") ||
			hasClass(el, "MathJax_Display") ||
			hasClass(el, "MathJax") ||
			tag === "mjx-container"
		) {
			cleanMathContainer(el);
		}
	}

	// 3. Convert safe <iframe> embeds (including protocol-relative //...) into clean bookmark/preview cards
	for (const iframe of toArray(body.querySelectorAll("iframe"))) {
		let rawSrc = (iframe.getAttribute("src") || iframe.getAttribute("data-src") || "").trim();
		if (rawSrc.startsWith("//")) {
			rawSrc = `https:${rawSrc}`;
		}
		if (rawSrc && /^https?:\/\//i.test(rawSrc) && iframe.parentNode && isElement(iframe.parentNode)) {
			const embed = normalizeEmbedInfo(rawSrc, iframe.getAttribute("title"));
			const card = doc.createElement("div");
			card.setAttribute("class", "article-embed-card");
			card.setAttribute("data-embed-url", embed.targetUrl);
			if (embed.thumbUrl) {
				card.setAttribute("data-thumb", embed.thumbUrl);
				const thumb = doc.createElement("img");
				thumb.setAttribute("class", "article-embed-thumb");
				thumb.setAttribute("src", embed.thumbUrl);
				thumb.setAttribute("alt", embed.altText);
				card.appendChild(thumb);
			}
			const link = doc.createElement("a");
			link.setAttribute("href", embed.targetUrl);
			link.setAttribute("target", "_blank");
			link.setAttribute("rel", "noopener noreferrer nofollow");
			link.textContent = embed.label;
			card.appendChild(link);
			iframe.parentNode.insertBefore(card, iframe);
		}
		iframe.remove();
	}

	// 4. Promote lazy-loading attributes on <img> FIRST (before <picture> fallback)
	const rescuedImages = new WeakSet<DomElementLike>();
	for (const img of toArray(body.querySelectorAll("img"))) {
		if (promoteLazyImageElement(img)) {
			rescuedImages.add(img);
		}
		for (const legacyAttr of LEGACY_LAZY_NON_DATA_ATTRS) {
			img.removeAttribute(legacyAttr);
		}
	}

	// 5. Unwrap <picture> after falling back to best <source srcset> if <img> lacks a valid src or is low-res
	for (const picture of toArray(body.querySelectorAll("picture"))) {
		const img = picture.querySelector("img");
		if (img) {
			const currentSrc = img.getAttribute("src");
			if (isPlaceholderImageSrc(currentSrc)) {
				const best = pickBestSourceUrlFromPicture(picture);
				if (best) {
					img.setAttribute("src", best);
					rescuedImages.add(img);
				}
			} else if (currentSrc && !isInternalProxyOrCidSrc(currentSrc) && isLowResOrThumbnailUrl(currentSrc)) {
				const bestCandidate = pickBestSourceCandidateFromPicture(picture);
				if (bestCandidate && isHigherResCandidate(bestCandidate, currentSrc)) {
					img.setAttribute("src", bestCandidate.url);
					rescuedImages.add(img);
				}
			}
			for (const source of toArray(picture.querySelectorAll("source"))) {
				source.remove();
			}
			unwrapElement(picture);
		} else {
			const best = pickBestSourceUrlFromPicture(picture);
			if (best && picture.parentNode && isElement(picture.parentNode)) {
				const newImg = doc.createElement("img");
				newImg.setAttribute("src", best);
				rescuedImages.add(newImg);
				picture.parentNode.insertBefore(newImg, picture);
			}
			picture.remove();
		}
	}

	// 5b. Finalize <img>: filter tracking pixels & unrescued placeholders, extract data-* dimensions, resolve baseUrl
	for (const img of toArray(body.querySelectorAll("img"))) {
		const wasRescued = rescuedImages.has(img);
		const inlineStyle = img.getAttribute("style");
		if (!wasRescued && hasHiddenOrTinyInlineStyle(inlineStyle)) {
			img.remove();
			continue;
		}

		const rawSrc = (img.getAttribute("src") || "").trim();
		const finalSrc = options.baseUrl ? resolveImgSrcWithBase(rawSrc, options.baseUrl) : resolveImgSrcWithBase(rawSrc, null);
		const origW = parsePixelSize(img.getAttribute("width"));
		const origH = parsePixelSize(img.getAttribute("height"));
		const extractedDims =
			origW === null || origW <= 2 || origH === null || origH <= 2 ? extractImageDataDimensions(img) : null;
		const w = extractedDims ? extractedDims.width : origW;
		const h = extractedDims ? extractedDims.height : origH;
		const isTinyPixelPair = !extractedDims && origW !== null && origW <= 2 && origH !== null && origH <= 2;

		if (!finalSrc || isPlaceholderImageSrc(finalSrc) || (!wasRescued && isTinyPixelPair)) {
			img.remove();
			continue;
		}

		img.setAttribute("src", finalSrc);
		img.removeAttribute("srcset");
		img.removeAttribute("sizes");

		const isEmbedThumb = hasClass(img, "article-embed-thumb");
		const alt = (img.getAttribute("alt") || "").trim();
		const isTinyDimension = !isTinyPixelPair && ((w !== null && w <= 48) || (h !== null && h <= 48));
		const isInlinePattern = INLINE_IMAGE_URL_PATTERNS.some((re) => re.test(finalSrc));
		const isEmojiAlt = alt.length > 0 && alt.length <= 4 && /^[\p{Emoji}\p{Extended_Pictographic}]+$/u.test(alt);

		const isInline = !isEmbedThumb && (isTinyDimension || isInlinePattern || isEmojiAlt);
		if (isInline) {
			img.setAttribute("data-inline", "true");
		}

		// Preserve valid numeric width/height pairs on block images so browsers compute aspect-ratio (reduces CLS)
		if (!isInline && w !== null && h !== null && w > 2 && h > 2 && w <= 8192 && h <= 8192) {
			img.setAttribute("width", String(Math.round(w)));
			img.setAttribute("height", String(Math.round(h)));
		} else {
			img.removeAttribute("width");
			img.removeAttribute("height");
		}

		img.setAttribute("loading", "lazy");
		img.setAttribute("decoding", "async");
		img.setAttribute("referrerpolicy", "no-referrer");
	}

	// 5c. Remove hidden non-image containers BEFORE stripping `style` (prevents hidden preheader/mso-hide text leaks)
	for (const el of toArray(body.querySelectorAll("*"))) {
		if (!el.parentNode) continue;
		const tag = tagOf(el);
		if (tag === "img" || tag === "picture" || tag === "noscript" || tag === "svg" || tag === "math") continue;
		if (isInsideTag(el, "svg") || isInsideTag(el, "math")) continue;
		// Never strip WeChat's main article wrapper `#js_content` which ships with `visibility: hidden`
		if ((el.getAttribute("id") || "").trim() === "js_content") continue;
		if (el.querySelector("img, picture, noscript, math")) continue;

		if (hasBooleanAttr(el, "hidden") || hasHiddenNonImageInlineStyle(el.getAttribute("style"))) {
			el.remove();
		}
	}

	// 6. Filter decorative/oversized UI <svg> icons; preserve & scope diagram SVGs
	let diagramSvgIndex = 0;
	for (const svg of toArray(body.querySelectorAll("svg"))) {
		let insideHeadingOrLink = false;
		let p = svg.parentNode;
		while (p && isElement(p)) {
			const pt = tagOf(p);
			if (pt === "a" || pt === "h1" || pt === "h2" || pt === "h3" || pt === "h4" || pt === "h5" || pt === "h6") {
				insideHeadingOrLink = true;
				break;
			}
			p = p.parentNode;
		}

		const ariaHidden = (svg.getAttribute("aria-hidden") || "").toLowerCase() === "true";
		const w = parsePixelSize(svg.getAttribute("width"));
		const h = parsePixelSize(svg.getAttribute("height"));
		const hasText = Boolean(svg.querySelector("text"));
		const shapeCount = svg.querySelectorAll("path, circle, rect, line, polyline, polygon, ellipse").length;

		if (insideHeadingOrLink && !hasText) {
			svg.remove();
			continue;
		}
		if (ariaHidden && !hasText && shapeCount <= 6) {
			svg.remove();
			continue;
		}
		if ((w !== null && w <= 40) || (h !== null && h <= 40)) {
			svg.setAttribute("class", "article-inline-svg");
			continue;
		}

		// Retained non-tiny diagram SVG: extract safe presentation styles & scope internal IDs
		normalizeDiagramSvg(svg, diagramSvgIndex);
		diagramSvgIndex++;
	}

	// 7. Collapse code highlight tables and unwrap layout tables (innermost first)
	const tables = toArray(body.querySelectorAll("table")).reverse();
	for (const table of tables) {
		if (!table.parentNode) continue;
		if (tryCollapseCodeHighlightTable(doc, table)) continue;
		if (isLayoutTable(table)) {
			unwrapLayoutTable(doc, table);
			continue;
		}
		// Wrap real data tables in a scroll container if not already wrapped
		const parent = table.parentNode;
		if (parent && isElement(parent) && !hasClass(parent, "article-table-wrap")) {
			const wrap = doc.createElement("div");
			wrap.setAttribute("class", "article-table-wrap");
			parent.insertBefore(wrap, table);
			wrap.appendChild(table);
		}
	}

	// 7.5 Normalize table cell text alignment (align / text-align) -> data-align BEFORE stripping align/style
	normalizeTableCellAlignments(body);

	// 7.6 Hoist code language from outer wrappers / data-lang onto <code> BEFORE stripping classes/attributes
	hoistCodeBlockLanguages(doc, body);

	// 7.7 Preserve & scope footnotes and in-page anchors BEFORE Step 9 strips arbitrary IDs
	preserveFootnotesAndAnchors(body);

	// 8. Unwrap legacy <font> and <center> tags
	for (const legacy of toArray(body.querySelectorAll("font, center"))) {
		unwrapElement(legacy);
	}

	// 9. Strip polluting classes, inline styles, event handlers, and legacy presentation attributes
	for (const el of toArray(body.querySelectorAll("*"))) {
		const tag = tagOf(el);
		const insideSvg = tag === "svg" || isInsideTag(el, "svg");
		const attrs = toArray(el.attributes);
		for (const attr of attrs) {
			const lower = attr.name.toLowerCase();
			if (lower === "id" && SAFE_SCOPED_ID_RE.test(attr.value.trim())) {
				continue;
			}
			if (lower === "dir") {
				const normalizedDir = attr.value.trim().toLowerCase();
				if (VALID_DIR_VALUES.has(normalizedDir)) {
					el.setAttribute("dir", normalizedDir);
				} else {
					el.removeAttribute(attr.name);
				}
				continue;
			}
			if (lower === "lang") {
				const trimmedLang = attr.value.trim();
				if (trimmedLang.length <= 35 && VALID_BCP47_LANG_RE.test(trimmedLang)) {
					el.setAttribute("lang", trimmedLang);
				} else {
					el.removeAttribute(attr.name);
				}
				continue;
			}
			if ((lower === "href" || lower === "src" || lower === "xlink:href") && /^\s*(?:javascript:|vbscript:|data:text\/html)/i.test(attr.value)) {
				el.removeAttribute(attr.name);
				continue;
			}
			if (lower.startsWith("on") || PRESENTATION_ATTRS.has(lower)) {
				el.removeAttribute(attr.name);
				continue;
			}
			if (lower === "class") {
				const kept = attr.value
					.split(/\s+/)
					.filter((c) => {
						if (!c) return false;
						if (ALLOWED_INTERNAL_CLASSES.has(c)) return true;
						if ((tag === "code" || tag === "pre") && CODE_LANG_CLASS_RE.test(c)) return true;
						return false;
					});
				if (kept.length > 0) {
					el.setAttribute("class", kept.join(" "));
				} else {
					el.removeAttribute(attr.name);
				}
				continue;
			}
			if ((lower === "width" || lower === "height") && !insideSvg && tag !== "video") {
				// Keep validated numeric width/height pairs on non-inline images (set in step 5b) to prevent CLS
				if (
					tag === "img" &&
					el.getAttribute("data-inline") !== "true" &&
					/^\d+$/.test((el.getAttribute("width") || "").trim()) &&
					/^\d+$/.test((el.getAttribute("height") || "").trim())
				) {
					continue;
				}
				el.removeAttribute(attr.name);
				continue;
			}
			if (lower.startsWith("data-") && !ALLOWED_DATA_ATTRS.has(lower)) {
				el.removeAttribute(attr.name);
				continue;
			}
		}
	}

	// 9.5 Wrap loose top-level text/inline runs directly under <body> into <p>
	const bodyNodes = toArray(body.childNodes);
	let inlineRun: DomNodeLike[] = [];
	const flushInlineRun = (beforeNode: DomNodeLike | null) => {
		const hasMeaningful = inlineRun.some((n) =>
			n.nodeType === TEXT_NODE ? (n.textContent || "").trim().length > 0 : isElement(n) && tagOf(n) !== "br",
		);
		if (hasMeaningful) {
			const p = doc.createElement("p");
			body.insertBefore(p, beforeNode);
			for (const n of inlineRun) {
				p.appendChild(n);
			}
		} else {
			for (const n of inlineRun) {
				if (isElement(n) && tagOf(n) === "br") n.remove();
			}
		}
		inlineRun = [];
	};
	for (const node of bodyNodes) {
		if (isElement(node) && BLOCK_LEVEL_TAGS.has(tagOf(node))) {
			if (inlineRun.length > 0) flushInlineRun(node);
		} else {
			inlineRun.push(node);
		}
	}
	if (inlineRun.length > 0) flushInlineRun(null);

	// 10. Convert <br><br> pseudo-paragraphs inside <p>/<div> into proper <p> blocks (skipping <pre> subtrees)
	for (const block of toArray(body.querySelectorAll("p, div"))) {
		if (!block.parentNode) continue;
		if (isInsideTag(block, "pre")) continue;
		if (hasClass(block, "article-table-wrap") || hasClass(block, "article-embed-card")) continue;
		splitDoubleBrIntoParagraphs(doc, block);
	}

	// 11. Trim leading/trailing <br> inside blocks
	for (const block of toArray(body.querySelectorAll("p, li, blockquote, td, th, figcaption"))) {
		trimEdgeBreaks(block);
	}

	// 12. Remove duplicate leading <h1>/<h2> that repeats the article title (descending through wrapper containers)
	if (options.articleTitle) {
		const normTitle = normalizeComparableTitle(options.articleTitle);
		if (normTitle.length >= 4) {
			const leadingHeading = findLeadingDuplicateHeading(body);
			if (leadingHeading) {
				const headingText = normalizeComparableTitle(leadingHeading.textContent || "");
				if (
					headingText &&
					(headingText === normTitle ||
						(normTitle.includes(headingText) && headingText.length >= normTitle.length * 0.75))
				) {
					leadingHeading.remove();
				}
			}
		}
	}

	// 13. Remove empty containers (bottom-up so nested empties collapse cleanly, skipping <pre> subtrees)
	for (const el of toArray(body.querySelectorAll("*")).reverse()) {
		if (el.parentNode && isEmptySemanticContainer(el)) {
			el.remove();
		}
	}

	// 14. Assign deterministic, safe section IDs to non-empty h1-h4 headings for dynamic TOC navigation
	let headingIndex = 0;
	for (const heading of toArray(body.querySelectorAll("h1, h2, h3, h4"))) {
		const text = (heading.textContent || "").replace(/\s+/g, " ").trim();
		if (!text) continue;
		const existingId = (heading.getAttribute("id") || "").trim();
		if (/^cf-anchor-[a-zA-Z0-9_-]+$/.test(existingId)) {
			// Keep existing in-page anchor target ID so internal links AND TOC both work
			continue;
		}
		heading.setAttribute("id", `cf-h-${headingIndex}`);
		headingIndex++;
	}
}

function isSafeInlineImageSrc(src: string): boolean {
	const trimmed = src.trim();
	if (!trimmed) return false;
	return (
		/^https?:\/\//i.test(trimmed) ||
		isInternalProxyOrCidSrc(trimmed) ||
		/^data:image\//i.test(trimmed)
	);
}

function serializeInlineChildren(
	root: DomElementLike,
	inlineMap: BlockInlineMap,
): { tagged: string; hasMarkup: boolean } {
	let hasMarkup = false;

	function walk(node: DomNodeLike): string {
		if (node.nodeType === TEXT_NODE) {
			return (node.textContent || "").replace(/\s+/g, " ");
		}
		if (!isElement(node)) return "";
		const tag = tagOf(node);

		if (tag === "br") {
			hasMarkup = true;
			return "<br/>";
		}
		if (tag === "img") {
			if (node.getAttribute("data-inline") === "true") {
				const src = (node.getAttribute("src") || "").trim();
				if (isSafeInlineImageSrc(src)) {
					const alt = (node.getAttribute("alt") || "").trim();
					if (!inlineMap.inlineImages) inlineMap.inlineImages = [];
					const idx = inlineMap.inlineImages.length;
					inlineMap.inlineImages.push({ src, alt });
					hasMarkup = true;
					return `<img${idx}/>`;
				}
			}
			return "";
		}
		if (tag === "svg" || tag === "script" || tag === "style") return "";

		if (tag === "code" || tag === "kbd") {
			const codeText = (node.textContent || "").trim();
			if (!codeText) return "";
			const idx = inlineMap.codes.length;
			inlineMap.codes.push({ tag, text: codeText });
			hasMarkup = true;
			return `<c${idx}/>`;
		}

		if (tag === "a") {
			const href = (node.getAttribute("href") || "").trim();
			const inner = toArray(node.childNodes).map(walk).join("");
			if (!inner.trim()) return "";
			if (href && isSafeLinkHref(href)) {
				const idx = inlineMap.links.length;
				inlineMap.links.push({ href });
				hasMarkup = true;
				return `<a${idx}>${inner}</a${idx}>`;
			}
			return inner;
		}

		if (tag === "strong" || tag === "b") {
			const inner = toArray(node.childNodes).map(walk).join("");
			if (!inner.trim()) return "";
			hasMarkup = true;
			return `<b>${inner}</b>`;
		}

		if (tag === "em" || tag === "i") {
			const inner = toArray(node.childNodes).map(walk).join("");
			if (!inner.trim()) return "";
			hasMarkup = true;
			return `<i>${inner}</i>`;
		}

		if (tag === "sup") {
			const inner = toArray(node.childNodes).map(walk).join("");
			if (!inner.trim()) return "";
			hasMarkup = true;
			return `<sup>${inner}</sup>`;
		}

		if (tag === "sub") {
			const inner = toArray(node.childNodes).map(walk).join("");
			if (!inner.trim()) return "";
			hasMarkup = true;
			return `<sub>${inner}</sub>`;
		}

		if (tag === "del" || tag === "s" || tag === "strike") {
			const inner = toArray(node.childNodes).map(walk).join("");
			if (!inner.trim()) return "";
			hasMarkup = true;
			return `<del>${inner}</del>`;
		}

		if (tag === "mark") {
			const inner = toArray(node.childNodes).map(walk).join("");
			if (!inner.trim()) return "";
			hasMarkup = true;
			return `<mark>${inner}</mark>`;
		}

		return toArray(node.childNodes).map(walk).join("");
	}

	const raw = toArray(root.childNodes).map(walk).join("");
	const tagged = raw.replace(/\s+/g, " ").trim();
	return { tagged, hasMarkup };
}

function isPureNonTranslatableText(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	// Pure URL or email
	if (/^(?:https?:\/\/\S+|mailto:\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,})$/i.test(trimmed)) return true;
	// Pure numbers, dates, versions, punctuation
	if (/^[\d\s.,:%$€£¥+\-*/=<>()[\]{}|\\/_~`'"!?;@#&^·•—–…]+$/.test(trimmed)) return true;
	// Single code-like identifier with underscores/slashes/dots (e.g. "foo_bar_baz" or "src/index.ts")
	if (!/\s/.test(trimmed) && /[/_\\.]/.test(trimmed) && /^[A-Za-z0-9._:/\\-]+$/.test(trimmed)) return true;
	return false;
}

function hasTranslatableDescendantBlock(el: DomElementLike): boolean {
	for (const desc of toArray(el.querySelectorAll("*"))) {
		const t = tagOf(desc);
		if (CANDIDATE_BLOCK_TAGS.has(t) || t === "pre" || t === "table" || t === "ul" || t === "ol") {
			return true;
		}
		if (t === "div" && !hasBlockElementChild(desc) && (desc.textContent || "").trim().length > 0) {
			return true;
		}
	}
	return false;
}

/**
 * Deterministically indexes all leaf translatable text blocks in `doc.body`,
 * assigning stable `data-t-id="b0"`, `"b1"`, ... independent of target language.
 */
export function indexTranslatableBlocks(doc: DomDocumentLike): TranslatableBlock[] {
	const body = doc.body;
	if (!body) return [];

	const blocks: TranslatableBlock[] = [];

	function registerElement(el: DomElementLike, tagNameOverride?: string): void {
		const plainText = (el.textContent || "").replace(/\s+/g, " ").trim();
		if (plainText.length < 2 || isPureNonTranslatableText(plainText)) return;

		const inlineMap: BlockInlineMap = { codes: [], links: [], inlineImages: [] };
		const { tagged, hasMarkup } = serializeInlineChildren(el, inlineMap);
		if (!tagged || isPureNonTranslatableText(plainText)) return;

		// Skip blocks whose entire content is just inline code/image tokens with no prose
		const withoutCodePlaceholders = tagged
			.replace(/<(?:c|img)\d+\/>/g, "")
			.replace(/<br\/>/g, " ")
			.replace(/<\/?(?:a\d+|b|i|sup|sub|del|mark)>/g, "")
			.trim();
		if (withoutCodePlaceholders.length < 2 || isPureNonTranslatableText(withoutCodePlaceholders)) return;

		const id = `b${blocks.length}`;
		el.setAttribute("data-t-id", id);
		blocks.push({
			id,
			tag: tagNameOverride || tagOf(el),
			plainText,
			taggedText: tagged,
			hasInlineMarkup: hasMarkup,
			inlineMap,
			element: el,
		});
	}

	function walk(el: DomElementLike): void {
		const tag = tagOf(el);
		if (SKIP_TRANSLATION_SUBTREE_TAGS.has(tag)) return;
		if (hasClass(el, "article-embed-card")) return;

		// Special case: <li> containing direct leading text AND a nested <ul>/<ol>
		if (tag === "li") {
			const childList = toArray(el.children).find((c) => {
				const ct = tagOf(c);
				return ct === "ul" || ct === "ol";
			});
			const hasNestedBlocks = hasTranslatableDescendantBlock(el);
			if (childList && !toArray(el.children).some((c) => tagOf(c) === "p")) {
				// Wrap leading inline nodes before the first nested list into <span class="cf-rss-li-head">
				const leadingNodes: DomNodeLike[] = [];
				for (const node of toArray(el.childNodes)) {
					if (node === childList) break;
					leadingNodes.push(node);
				}
				const leadingText = leadingNodes.map((n) => n.textContent || "").join("").trim();
				if (leadingText.length >= 2) {
					const existingHead = leadingNodes.find((n) => isElement(n) && hasClass(n, "cf-rss-li-head"));
					if (existingHead && isElement(existingHead)) {
						registerElement(existingHead, "li");
					} else {
						const span = doc.createElement("span");
						span.setAttribute("class", "cf-rss-li-head");
						el.insertBefore(span, childList);
						for (const n of leadingNodes) {
							span.appendChild(n);
						}
						registerElement(span, "li");
					}
				}
				// Recurse into nested lists
				for (const child of toArray(el.children)) {
					if (!hasClass(child, "cf-rss-li-head")) {
						walk(child);
					}
				}
				return;
			}
			if (!hasNestedBlocks) {
				registerElement(el);
				return;
			}
		} else if (CANDIDATE_BLOCK_TAGS.has(tag)) {
			if (!hasTranslatableDescendantBlock(el)) {
				registerElement(el);
				return;
			}
		} else if (tag === "div" && !hasBlockElementChild(el) && !hasClass(el, "article-table-wrap")) {
			registerElement(el, "div");
			return;
		}

		for (const child of toArray(el.children)) {
			walk(child);
		}
	}

	for (const child of toArray(body.children)) {
		walk(child);
	}

	return blocks;
}

/**
 * Determines whether a block's text actually needs translation into `targetLanguage`.
 * Preserves short headings (e.g. "Overview", "Why?") while skipping text already in target language.
 */
export function needsBlockTranslation(plainText: string, targetLanguage = "zh-CN"): boolean {
	const trimmed = plainText.trim();
	if (!trimmed || isPureNonTranslatableText(trimmed)) return false;

	const cjkCount = (trimmed.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
	const jpKrCount = (trimmed.match(/[\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
	const latinCount = (trimmed.match(/[A-Za-z]/g) || []).length;
	const meaningful = cjkCount + jpKrCount + latinCount;
	if (meaningful < 2) return false;

	if (/^zh/i.test(targetLanguage)) {
		// Already predominantly Chinese -> skip translating
		if (cjkCount >= 2 && cjkCount / meaningful >= 0.28) return false;
		return latinCount + jpKrCount >= 2;
	}

	if (/^en/i.test(targetLanguage)) {
		return cjkCount + jpKrCount >= 2;
	}

	return meaningful >= 3;
}

/**
 * Safely hydrates LLM translated text containing our inline placeholders
 * (`<c0/>`, `<img0/>`, `<br/>`, `<a0>...</a0>`, `<b>...</b>`, `<i>...</i>`,
 * `<sup>...</sup>`, `<sub>...</sub>`, `<del>...</del>`, `<mark>...</mark>`) into XSS-safe HTML.
 */
export function hydrateTranslatedInline(translatedRaw: string, inlineMap: BlockInlineMap): string {
	let html = escapeHtmlText(translatedRaw.trim());

	// 1. Restore protected inline code / kbd tokens (<c0/> or <c0></c0>)
	html = html.replace(/&lt;c(\d+)(?:\s*\/&gt;|&gt;&lt;\/c\1&gt;)/gi, (_match, numStr) => {
		const item = inlineMap.codes[Number(numStr)];
		if (!item) return "";
		return `<${item.tag}>${escapeHtmlText(item.text)}</${item.tag}>`;
	});

	// 1b. Restore protected inline images / emojis (<img0/> or <img0></img0>)
	html = html.replace(/&lt;img(\d+)(?:\s*\/&gt;|&gt;&lt;\/img\1&gt;)/gi, (_match, numStr) => {
		const item = inlineMap.inlineImages?.[Number(numStr)];
		if (!item || !isSafeInlineImageSrc(item.src)) return "";
		const altAttr = item.alt ? ` alt="${escapeHtmlText(item.alt)}"` : ' alt=""';
		return `<img src="${escapeHtmlText(item.src)}"${altAttr} data-inline="true" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`;
	});

	// 1c. Restore explicit line breaks (<br/> or <br>)
	html = html.replace(/&lt;br\s*\/?&gt;/gi, "<br>");

	// 2. Restore inline semantic wrappers (bold, italic, sup, sub, del/s, mark)
	html = html.replace(/&lt;b&gt;([\s\S]*?)&lt;\/b&gt;/gi, "<strong>$1</strong>");
	html = html.replace(/&lt;i&gt;([\s\S]*?)&lt;\/i&gt;/gi, "<em>$1</em>");
	html = html.replace(/&lt;sup&gt;([\s\S]*?)&lt;\/sup&gt;/gi, "<sup>$1</sup>");
	html = html.replace(/&lt;sub&gt;([\s\S]*?)&lt;\/sub&gt;/gi, "<sub>$1</sub>");
	html = html.replace(/&lt;(?:del|s)&gt;([\s\S]*?)&lt;\/(?:del|s)&gt;/gi, "<del>$1</del>");
	html = html.replace(/&lt;mark&gt;([\s\S]*?)&lt;\/mark&gt;/gi, "<mark>$1</mark>");

	// 3. Restore links (<a0>text</a0>) using original validated hrefs
	html = html.replace(/&lt;a(\d+)&gt;([\s\S]*?)&lt;\/a\1&gt;/gi, (_match, numStr, inner) => {
		const link = inlineMap.links[Number(numStr)];
		if (!link || !isSafeLinkHref(link.href)) return inner;
		if (link.href.startsWith("#") || /^mailto:/i.test(link.href)) {
			return `<a href="${escapeHtmlText(link.href)}">${inner}</a>`;
		}
		return `<a href="${escapeHtmlText(link.href)}" target="_blank" rel="noopener noreferrer nofollow">${inner}</a>`;
	});

	// 4. Clean up any stray/unmatched placeholder markers the model may have emitted
	html = html.replace(/&lt;\/?(?:a\d+|c\d+|img\d+|b|i|sup|sub|del|s|mark)\s*\/?&gt;/gi, "");

	return html.trim();
}
