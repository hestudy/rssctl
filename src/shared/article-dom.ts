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
	/\/(spacer|blank|pixel|transparent|placeholder|grey|gray|loading)\.(gif|png|jpg|webp|svg)(\?|$)/i,
	/1x1\.(gif|png|webp)(\?|$)/i,
];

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

function pickBestSrcFromSrcset(srcset: string | null): string | null {
	if (!srcset) return null;
	const candidates = srcset
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const tokens = part.split(/\s+/);
			const url = tokens[0];
			const descriptor = tokens[1] || "";
			let score = 1;
			const wMatch = descriptor.match(/^(\d+)w$/i);
			const xMatch = descriptor.match(/^(\d+(?:\.\d+)?)x$/i);
			if (wMatch) score = Number(wMatch[1]);
			else if (xMatch) score = Number(xMatch[1]) * 1000;
			return { url, score };
		})
		.filter((c) => Boolean(c.url));
	if (candidates.length === 0) return null;
	candidates.sort((a, b) => b.score - a.score);
	return candidates[0].url;
}

function isPlaceholderImageSrc(src: string | null): boolean {
	if (!src || !src.trim()) return true;
	const trimmed = src.trim();
	return PLACEHOLDER_SRC_PATTERNS.some((re) => re.test(trimmed));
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
export function normalizeArticleDocument(doc: DomDocumentLike, options: NormalizeArticleOptions = {}): void {
	const body = doc.body;
	if (!body) return;

	// 1. Rescue images hidden inside <noscript> (common lazy-load pattern on Medium / WordPress / Substack)
	for (const noscript of toArray(body.querySelectorAll("noscript"))) {
		const imgs = toArray(noscript.querySelectorAll("img"));
		if (imgs.length > 0 && noscript.parentNode && isElement(noscript.parentNode)) {
			for (const img of imgs) {
				noscript.parentNode.insertBefore(img, noscript);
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

	// 4. Unwrap <picture> after promoting best <source srcset> if needed
	for (const picture of toArray(body.querySelectorAll("picture"))) {
		const img = picture.querySelector("img");
		if (img) {
			const currentSrc = img.getAttribute("src");
			if (isPlaceholderImageSrc(currentSrc)) {
				const sources = toArray(picture.querySelectorAll("source"));
				for (const srcEl of sources) {
					const best = pickBestSrcFromSrcset(srcEl.getAttribute("srcset") || srcEl.getAttribute("data-srcset"));
					if (best && !isPlaceholderImageSrc(best)) {
						img.setAttribute("src", best);
						break;
					}
				}
			}
			for (const source of toArray(picture.querySelectorAll("source"))) {
				source.remove();
			}
			unwrapElement(picture);
		} else {
			picture.remove();
		}
	}

	// 5. Normalize <img> lazy attributes, filter 1x1 pixels, mark inline icons/emojis/badges
	for (const img of toArray(body.querySelectorAll("img"))) {
		const currentSrc = img.getAttribute("src");
		if (isPlaceholderImageSrc(currentSrc)) {
			const candidates = [
				img.getAttribute("data-src"),
				img.getAttribute("data-original"),
				img.getAttribute("data-lazy-src"),
				img.getAttribute("data-actualsrc"),
				img.getAttribute("data-url"),
				pickBestSrcFromSrcset(img.getAttribute("data-srcset")),
				pickBestSrcFromSrcset(img.getAttribute("srcset")),
			];
			const chosen = candidates.find((c) => c && !isPlaceholderImageSrc(c));
			if (chosen) {
				img.setAttribute("src", chosen.trim());
			}
		}

		const finalSrc = (img.getAttribute("src") || "").trim();
		const w = parsePixelSize(img.getAttribute("width"));
		const h = parsePixelSize(img.getAttribute("height"));

		if (!finalSrc || ((w !== null && w <= 2) && (h !== null && h <= 2))) {
			img.remove();
			continue;
		}

		const alt = (img.getAttribute("alt") || "").trim();
		const isTinyDimension = (w !== null && w <= 48) || (h !== null && h <= 48);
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
