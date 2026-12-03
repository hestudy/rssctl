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

/**
 * Normalizes article HTML and indexes deterministic `data-t-id="bN"` blocks
 * using the exact same rules as the Worker backend. Also repairs legacy R2 HTML on the fly.
 */
export function buildNormalizedArticleHtml(rawHtml: string, articleTitle?: string | null): string {
	if (!rawHtml || !rawHtml.trim()) return "";
	if (typeof DOMParser === "undefined") return rawHtml;

	try {
		const parser = new DOMParser();
		const doc = parser.parseFromString(`<!DOCTYPE html><html><body>${rawHtml}</body></html>`, "text/html");
		const domDoc = doc as unknown as DomDocumentLike;
		normalizeArticleDocument(domDoc, { articleTitle });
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
		if (node.nodeType === Node.TEXT_NODE) {
			return targetDoc.createTextNode(node.textContent || "");
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return null;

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

/**
 * Imperatively syncs translated block HTML into `[data-t-id]` nodes inside the live article container
 * without re-mounting the container or flickering loaded images.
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

		const existingTr = el.querySelector<HTMLElement>(":scope > .cf-rss-tr");

		if (!translatedHtml) {
			if (existingTr) existingTr.remove();
			el.removeAttribute("data-has-translation");
			continue;
		}

		// Wrap original children once in `.cf-rss-orig` so CSS can cleanly mute/hide original text
		let origWrap = el.querySelector<HTMLElement>(":scope > .cf-rss-orig");
		if (!origWrap) {
			origWrap = doc.createElement("span");
			origWrap.className = "cf-rss-orig";
			const toMove = Array.from(el.childNodes).filter(
				(n) => !(n.nodeType === Node.ELEMENT_NODE && (n as Element).classList.contains("cf-rss-tr")),
			);
			for (const child of toMove) {
				origWrap.appendChild(child);
			}
			el.insertBefore(origWrap, el.firstChild);
		}

		let trNode = existingTr;
		if (!trNode) {
			trNode = doc.createElement("span");
			trNode.className = options?.animateNew ? "cf-rss-tr anim-tr-reveal" : "cf-rss-tr";
			el.appendChild(trNode);
		}

		if (trNode.dataset.renderedHtml !== translatedHtml) {
			trNode.replaceChildren(buildSafeInlineFragment(doc, translatedHtml));
			trNode.dataset.renderedHtml = translatedHtml;
		}
		el.setAttribute("data-has-translation", "true");
	}
}
