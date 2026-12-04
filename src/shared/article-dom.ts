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

const MEDIA_OR_VOID_SIGNIFICANT_TAGS = new Set(["img", "video", "audio", "svg", "hr", "table", "pre", "iframe"]);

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
	"dir",
	"lang",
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
	"article-inline-svg",
	"cf-rss-li-head",
	"cf-rss-orig",
	"cf-rss-tr",
]);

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
	if (/^(?:javascript|vbscript|data:text\/html|mailto|tel):/i.test(trimmed)) return false;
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

/**
 * WHATWG-compliant comma-safe srcset parser.
 * Preserves URLs containing commas (Substack, Cloudinary, Cloudflare `/cdn-cgi/image/...`,
 * Beehiiv, Aliyun OSS/Qiniu transform parameters) instead of splitting naively on `,`.
 */
export function pickBestSrcFromSrcset(srcset: string | null): string | null {
	if (!srcset) return null;
	const input = srcset.trim();
	if (!input) return null;

	const candidates: Array<{ url: string; score: number }> = [];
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
					candidates.push({ url: cleaned, score: 1 });
				}
			}
			continue;
		}

		const cleanedUrl = decodeBasicUrlEntities(url.trim());
		if (!cleanedUrl || isPlaceholderImageSrc(cleanedUrl)) continue;

		let score = 1;
		const firstDescToken = descriptor.split(/\s+/)[0] || "";
		const wMatch = firstDescToken.match(/^(\d+)w$/i);
		const xMatch = firstDescToken.match(/^(\d+(?:\.\d+)?)x$/i);
		if (wMatch) score = Number(wMatch[1]);
		else if (xMatch) score = Number(xMatch[1]) * 1000;

		candidates.push({ url: cleanedUrl, score });
	}

	if (candidates.length === 0) return null;
	candidates.sort((a, b) => b.score - a.score);
	return candidates[0].url;
}

export function isPlaceholderImageSrc(src: string | null): boolean {
	if (!src || !src.trim()) return true;
	const trimmed = src.trim();
	if (isTinyDataImagePlaceholder(trimmed)) return true;
	return PLACEHOLDER_SRC_PATTERNS.some((re) => re.test(trimmed));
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

function pickBestSourceUrlFromPicture(picture: DomElementLike): string | null {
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
		const best = pickBestSrcFromSrcset(srcEl.getAttribute("srcset") || srcEl.getAttribute("data-srcset"));
		if (best && !isPlaceholderImageSrc(best)) {
			return best;
		}
	}
	return null;
}

/**
 * Promotes lazy-loading attributes on an `<img>` element into `src`.
 * Returns true if `src` was promoted from a lazy attribute.
 */
export function promoteLazyImageElement(img: DomElementLike): boolean {
	const currentSrc = img.getAttribute("src");
	if (isInternalProxyOrCidSrc(currentSrc)) {
		return false;
	}

	const currentIsWeak =
		isPlaceholderImageSrc(currentSrc) || (currentSrc != null && /^data:image\//i.test(currentSrc.trim()));

	// 1. High-confidence lazy attributes win even when `src` is a spinner/LQIP/low-res URL
	for (const attr of HIGH_CONFIDENCE_LAZY_ATTRS) {
		const val = img.getAttribute(attr);
		if (isValidLazyImageUrl(val)) {
			const cleaned = decodeBasicUrlEntities(val).trim();
			if (cleaned !== (currentSrc || "").trim()) {
				img.setAttribute("src", cleaned);
				return true;
			}
			return false;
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
	}

	return false;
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

function tryCollapseCodeHighlightTable(table: DomElementLike): boolean {
	const pres = toArray(table.querySelectorAll("pre"));
	if (pres.length === 0) return false;
	const rows = toArray(table.querySelectorAll("tr"));
	if (rows.length === 0 || rows.length > 2) return false;

	const firstRowCells = toArray(rows[0].children).filter((c) => {
		const t = tagOf(c);
		return t === "td" || t === "th";
	});
	if (firstRowCells.length !== 2) return false;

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

	if (!codePre || !table.parentNode || !isElement(table.parentNode)) return false;
	table.parentNode.insertBefore(codePre, table);
	table.remove();
	return true;
}

function isLayoutTable(table: DomElementLike): boolean {
	const role = (table.getAttribute("role") || "").toLowerCase();
	if (role === "presentation" || role === "none") return true;

	// Nested table is almost always email/newsletter layout scaffolding
	if (table.querySelector("table")) return true;

	const ths = table.querySelectorAll("th");
	const hasHeaderCells = ths.length > 0;

	const directRows = toArray(table.querySelectorAll("tr")).filter((tr) => {
		// Ensure this tr belongs directly to this table (not nested, though nested already returned true)
		let p = tr.parentNode;
		while (p && isElement(p)) {
			const pt = tagOf(p);
			if (pt === "table") return p === table;
			p = p.parentNode;
		}
		return false;
	});

	if (directRows.length === 0) return true;

	let maxCols = 0;
	let nonEmptyRows = 0;
	let multiCellDataRows = 0;
	for (const tr of directRows) {
		const cells = toArray(tr.children).filter((c) => {
			const t = tagOf(c);
			return t === "td" || t === "th";
		});
		if (cells.length > maxCols) maxCols = cells.length;
		const nonEmptyCells = cells.filter((c) => (c.textContent || "").trim().length > 0 || c.querySelector("img, svg, pre"));
		if (nonEmptyCells.length > 0) nonEmptyRows++;
		if (nonEmptyCells.length >= 2) multiCellDataRows++;
	}

	if (nonEmptyRows === 0) return true;
	if (maxCols <= 1) return true;

	if (!hasHeaderCells) {
		// Only 1 non-empty cell per row despite multiple spacer columns
		if (multiCellDataRows === 0) return true;

		// Contains rich article block structure inside cells -> layout wrapper
		if (table.querySelector("h1, h2, h3, h4, h5, h6, blockquote, article, section, figure, pre")) {
			return true;
		}

		const cells = toArray(table.querySelectorAll("td"));
		for (const td of cells) {
			if (td.querySelectorAll("p").length >= 2) return true;
			if ((td.textContent || "").trim().length > 320) return true;
		}
	}

	return false;
}

function unwrapLayoutTable(doc: DomDocumentLike, table: DomElementLike): void {
	const parent = table.parentNode;
	if (!parent || !isElement(parent)) return;

	const cells = toArray(table.querySelectorAll("td, th"));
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
	if (!["p", "div", "span", "section", "header", "footer", "aside", "figure", "blockquote", "li"].includes(tag)) {
		return false;
	}
	if (hasClass(el, "article-embed-card") || hasClass(el, "article-table-wrap")) return false;
	const text = (el.textContent || "").replace(/[\s\u00a0\u200b]+/g, "");
	if (text.length > 0) return false;
	for (const desc of toArray(el.querySelectorAll("*"))) {
		if (MEDIA_OR_VOID_SIGNIFICANT_TAGS.has(tagOf(desc))) return false;
	}
	return true;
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

	// 2. Remove dangerous tags
	for (const el of toArray(body.querySelectorAll("*"))) {
		if (DANGEROUS_TAGS.has(tagOf(el))) {
			el.remove();
		}
	}

	// 3. Convert safe <iframe> embeds into clean bookmark cards instead of leaving blank holes
	for (const iframe of toArray(body.querySelectorAll("iframe"))) {
		const rawSrc = (iframe.getAttribute("src") || iframe.getAttribute("data-src") || "").trim();
		if (rawSrc && /^https?:\/\//i.test(rawSrc) && iframe.parentNode && isElement(iframe.parentNode)) {
			const card = doc.createElement("div");
			card.setAttribute("class", "article-embed-card");
			card.setAttribute("data-embed-url", rawSrc);
			const link = doc.createElement("a");
			link.setAttribute("href", rawSrc);
			link.setAttribute("target", "_blank");
			link.setAttribute("rel", "noopener noreferrer nofollow");
			link.textContent = `↗ 打开${describeEmbedUrl(rawSrc)}`;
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

	// 5. Unwrap <picture> after falling back to best <source srcset> only if <img> still lacks a valid src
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

	// 5b. Finalize <img>: filter tracking pixels & unrescued placeholders, resolve baseUrl, set attributes
	for (const img of toArray(body.querySelectorAll("img"))) {
		const wasRescued = rescuedImages.has(img);
		const inlineStyle = img.getAttribute("style");
		if (!wasRescued && hasHiddenOrTinyInlineStyle(inlineStyle)) {
			img.remove();
			continue;
		}

		const rawSrc = (img.getAttribute("src") || "").trim();
		const finalSrc = options.baseUrl ? resolveImgSrcWithBase(rawSrc, options.baseUrl) : resolveImgSrcWithBase(rawSrc, null);
		const w = parsePixelSize(img.getAttribute("width"));
		const h = parsePixelSize(img.getAttribute("height"));
		const isTinyPixelPair = w !== null && w <= 2 && h !== null && h <= 2;

		if (!finalSrc || isPlaceholderImageSrc(finalSrc) || (!wasRescued && isTinyPixelPair)) {
			img.remove();
			continue;
		}

		img.setAttribute("src", finalSrc);
		img.removeAttribute("srcset");
		img.removeAttribute("sizes");

		const alt = (img.getAttribute("alt") || "").trim();
		const isTinyDimension = !isTinyPixelPair && ((w !== null && w <= 48) || (h !== null && h <= 48));
		const isInlinePattern = INLINE_IMAGE_URL_PATTERNS.some((re) => re.test(finalSrc));
		const isEmojiAlt = alt.length > 0 && alt.length <= 4 && /^[\p{Emoji}\p{Extended_Pictographic}]+$/u.test(alt);

		const isInline = isTinyDimension || isInlinePattern || isEmojiAlt;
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

	// 6. Filter decorative/oversized UI <svg> icons; keep diagram SVGs constrained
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
		}
	}

	// 7. Collapse code highlight tables and unwrap layout tables (innermost first)
	const tables = toArray(body.querySelectorAll("table")).reverse();
	for (const table of tables) {
		if (!table.parentNode) continue;
		if (tryCollapseCodeHighlightTable(table)) continue;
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

	// 8. Unwrap legacy <font> and <center> tags
	for (const legacy of toArray(body.querySelectorAll("font, center"))) {
		unwrapElement(legacy);
	}

	// 9. Strip polluting classes, inline styles, event handlers, and legacy presentation attributes
	for (const el of toArray(body.querySelectorAll("*"))) {
		const tag = tagOf(el);
		const attrs = toArray(el.attributes);
		for (const attr of attrs) {
			const lower = attr.name.toLowerCase();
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
						if ((tag === "code" || tag === "pre") && /^(?:language|lang)-[a-z0-9_+-]+$/i.test(c)) return true;
						return false;
					});
				if (kept.length > 0) {
					el.setAttribute("class", kept.join(" "));
				} else {
					el.removeAttribute(attr.name);
				}
				continue;
			}
			if ((lower === "width" || lower === "height") && tag !== "svg" && tag !== "video") {
				// Keep validated numeric width/height pairs on non-inline images (set in step 5) to prevent CLS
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
			if (lower.startsWith("data-") && !["data-original-src", "data-inline", "data-t-id", "data-embed-url"].includes(lower)) {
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

	// 10. Convert <br><br> pseudo-paragraphs inside <p>/<div> into proper <p> blocks
	for (const block of toArray(body.querySelectorAll("p, div"))) {
		if (!block.parentNode) continue;
		if (hasClass(block, "article-table-wrap") || hasClass(block, "article-embed-card")) continue;
		splitDoubleBrIntoParagraphs(doc, block);
	}

	// 11. Trim leading/trailing <br> inside blocks
	for (const block of toArray(body.querySelectorAll("p, li, blockquote, td, th, figcaption"))) {
		trimEdgeBreaks(block);
	}

	// 12. Remove duplicate leading <h1>/<h2> that repeats the article title
	if (options.articleTitle) {
		const normTitle = normalizeComparableTitle(options.articleTitle);
		if (normTitle.length >= 4) {
			const firstMeaningful = toArray(body.children).find(
				(c) => (c.textContent || "").trim().length > 0 || Boolean(c.querySelector("img, svg, pre, table")),
			);
			if (firstMeaningful) {
				const firstTag = tagOf(firstMeaningful);
				if (firstTag === "h1" || firstTag === "h2") {
					const headingText = normalizeComparableTitle(firstMeaningful.textContent || "");
					if (headingText && (headingText === normTitle || normTitle.includes(headingText) && headingText.length >= normTitle.length * 0.75)) {
						firstMeaningful.remove();
					}
				}
			}
		}
	}

	// 13. Remove empty containers (bottom-up so nested empties collapse cleanly)
	for (const el of toArray(body.querySelectorAll("*")).reverse()) {
		if (el.parentNode && isEmptySemanticContainer(el)) {
			el.remove();
		}
	}

	// 14. Assign deterministic, safe section IDs to non-empty h2/h3 headings for long-article TOC navigation
	let headingIndex = 0;
	for (const heading of toArray(body.querySelectorAll("h2, h3"))) {
		const text = (heading.textContent || "").replace(/\s+/g, " ").trim();
		if (!text) continue;
		heading.setAttribute("id", `cf-h-${headingIndex}`);
		headingIndex++;
	}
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

		if (tag === "br") return " ";
		if (tag === "img" || tag === "svg" || tag === "script" || tag === "style") return "";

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

		const inlineMap: BlockInlineMap = { codes: [], links: [] };
		const { tagged, hasMarkup } = serializeInlineChildren(el, inlineMap);
		if (!tagged || isPureNonTranslatableText(plainText)) return;

		// Skip blocks whose entire content is just inline code tokens with no prose
		const withoutCodePlaceholders = tagged.replace(/<c\d+\/>/g, "").replace(/<\/?[abi]\d*>/g, "").trim();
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
 * (`<c0/>`, `<a0>...</a0>`, `<b>...</b>`, `<i>...</i>`) into XSS-safe HTML.
 */
export function hydrateTranslatedInline(translatedRaw: string, inlineMap: BlockInlineMap): string {
	let html = escapeHtmlText(translatedRaw.trim());

	// 1. Restore protected inline code / kbd tokens (<c0/> or <c0></c0>)
	html = html.replace(/&lt;c(\d+)(?:\s*\/&gt;|&gt;&lt;\/c\1&gt;)/gi, (_match, numStr) => {
		const item = inlineMap.codes[Number(numStr)];
		if (!item) return "";
		return `<${item.tag}>${escapeHtmlText(item.text)}</${item.tag}>`;
	});

	// 2. Restore bold / italic wrappers
	html = html.replace(/&lt;b&gt;([\s\S]*?)&lt;\/b&gt;/gi, "<strong>$1</strong>");
	html = html.replace(/&lt;i&gt;([\s\S]*?)&lt;\/i&gt;/gi, "<em>$1</em>");

	// 3. Restore links (<a0>text</a0>) using original validated hrefs
	html = html.replace(/&lt;a(\d+)&gt;([\s\S]*?)&lt;\/a\1&gt;/gi, (_match, numStr, inner) => {
		const link = inlineMap.links[Number(numStr)];
		if (!link || !isSafeLinkHref(link.href)) return inner;
		return `<a href="${escapeHtmlText(link.href)}" target="_blank" rel="noopener noreferrer nofollow">${inner}</a>`;
	});

	// 4. Clean up any stray/unmatched placeholder markers the model may have emitted
	html = html.replace(/&lt;\/?(?:a\d+|c\d+|b|i)\s*\/?&gt;/gi, "");

	return html.trim();
}
