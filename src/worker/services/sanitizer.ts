import { parseHTML } from "linkedom";
import { type DomDocumentLike, normalizeArticleDocument } from "../../shared/article-dom";
import { buildSignedImageProxyPath, isSafeHttpUrl } from "./crypto";

const TRACKER_PATTERNS = [
	/open\.substack\.com\/o\//i,
	/list-manage\.com\/track\/open/i,
	/mandrillapp\.com\/track\/open/i,
	/sendgrid\.net\/wf\/open/i,
	/mailgun\.[^/]+\/(?:o|track|open)\//i,
	/email\.mg\.[^/]+\/o\//i,
	/beehiiv\.com\/.*\/open(?:\/|\?|$)/i,
	/convertkit-mail\d?\.com\/(?:o|track)\//i,
	/pixel\.(wp|quantserve|facebook|twitter)\./i,
	/\/track\/open(?:\/|\?|$)/i,
	/1x1\.(gif|png|webp)(\?|$)/i,
	/spacer\.(gif|png|webp)(\?|$)/i,
];

function decodeUrlEntities(raw: string): string {
	let out = raw;
	for (let i = 0; i < 2; i++) {
		const next = decodeHtmlEntities(out);
		if (next === out) break;
		out = next;
	}
	return out;
}

function isTrackingPixel(src: string, width: string | null, height: string | null): boolean {
	if ((width === "1" || width === "0") && (height === "1" || height === "0")) {
		return true;
	}
	return TRACKER_PATTERNS.some((pattern) => pattern.test(src));
}

function isInternalCidImagePath(url: string): boolean {
	return /^\/api\/cid-image\?key=[^&\s]+(?:&sig=[^&\s]+)?$/i.test(url);
}

function resolveUrl(
	raw: string,
	baseUrl?: string | null,
	options?: { allowInternalCid?: boolean },
): string | null {
	const trimmed = decodeUrlEntities(raw).trim();
	if (!trimmed) return null;
	if (/^(?:javascript:|vbscript:|data:text\/html)/i.test(trimmed)) {
		return null;
	}
	if (/^data:image\//i.test(trimmed)) {
		return trimmed;
	}
	if (options?.allowInternalCid && isInternalCidImagePath(trimmed)) {
		return trimmed;
	}

	const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;

	let validBase: string | null = null;
	if (baseUrl) {
		try {
			const parsedBase = new URL(decodeUrlEntities(baseUrl).trim());
			if (parsedBase.protocol === "http:" || parsedBase.protocol === "https:") {
				validBase = parsedBase.toString();
			}
		} catch {
			validBase = null;
		}
	}

	if (validBase) {
		try {
			const resolved = new URL(candidate, validBase).toString();
			if (isSafeHttpUrl(resolved)) return resolved;
		} catch {
			// Fall through to absolute URL parsing so a bad baseUrl never kills absolute URLs
		}
	}

	try {
		const resolved = new URL(candidate).toString();
		return isSafeHttpUrl(resolved) ? resolved : null;
	} catch {
		return null;
	}
}

function isSafeMailtoHref(href: string): boolean {
	if (!/^mailto:/i.test(href)) return false;
	if (/[\u0000-\u001f\u007f]/.test(href)) return false;
	const rest = href.slice("mailto:".length).trim();
	if (!rest) return false;
	try {
		const parsed = new URL(href);
		return parsed.protocol === "mailto:";
	} catch {
		return false;
	}
}

function isSafeFragmentHref(href: string): boolean {
	return href.startsWith("#") && !/[\u0000-\u001f\u007f\s"'<>]/.test(href);
}

function isDangerousUriValue(value: string): boolean {
	const compact = decodeUrlEntities(value)
		.replace(/[\u0000-\u0020\u007f]+/g, "")
		.toLowerCase();
	return (
		compact.startsWith("javascript:") ||
		compact.startsWith("vbscript:") ||
		compact.startsWith("data:text/html")
	);
}

function isSafeScopedId(id: string): boolean {
	const trimmed = id.trim();
	return /^cf-(?:anchor|h|svg)-[^\s"'<>]+$/i.test(trimmed);
}

const TRAILING_ADDRESS_OR_COPYRIGHT_RE =
	/(?:©|&copy;|copyright\b|\ball\s+rights\s+reserved\b|\b(?:street|st\.|avenue|ave\.|boulevard|blvd\.|road|rd\.|suite|ste\.|pmb|p\.?o\.?\s*box)\b.*\b\d{4,6}\b|\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b|sent\s+to\s+[^\s@]+@[^\s@]+|mailing\s+address|privacy\s+policy|terms\s+of\s+(?:service|use))/i;

const NEWSLETTER_FOOTER_LINK_RE =
	/(?:unsubscribe|manage\s+(?:your\s+)?(?:subscription|preferences|email)|update\s+(?:your\s+)?(?:preferences|subscription)|email\s+preferences|view\s+(?:this\s+(?:post|email)\s+)?(?:on\s+the\s+web|in\s+(?:your\s+)?browser)|退订|取消订阅)/i;

function stripTrailingNewsletterFooterDom(body: {
	children: ArrayLike<unknown>;
}): void {
	type Elem = {
		tagName: string;
		textContent: string | null;
		children: ArrayLike<Elem>;
		querySelector(sel: string): Elem | null;
		remove(): void;
	};

	let container = body as { children: ArrayLike<Elem> };
	// Descend into a single outer wrapper (e.g. <div> or <article>) if present
	for (let depth = 0; depth < 3; depth++) {
		const kids = Array.from(container.children);
		if (kids.length !== 1) break;
		const only = kids[0];
		const tag = (only.tagName || "").toLowerCase();
		if (tag === "div" || tag === "section" || tag === "article" || tag === "main") {
			container = only;
		} else {
			break;
		}
	}

	const children = Array.from(container.children);
	if (children.length < 2) return;

	const hasDisqualifyingStructure = (el: Elem): boolean =>
		Boolean(el.querySelector("h1, h2, h3, pre, article, main, blockquote, video, audio"));

	const isStrongFooterBlock = (el: Elem): boolean => {
		const tag = (el.tagName || "").toLowerCase();
		if (tag === "hr") return false;
		if (hasDisqualifyingStructure(el)) return false;
		const text = (el.textContent || "").replace(/\s+/g, " ").trim();
		if (!text || text.length > 420) return false;
		if (!NEWSLETTER_BOILERPLATE_RE.test(text)) return false;
		// For container blocks, ensure we don't strip a multi-paragraph body wrapper unless it is a compact footer
		if (tag === "div" || tag === "section") {
			const subKids = Array.from(el.children);
			if (subKids.length > 6) return false;
			if (text.length > 360 && !NEWSLETTER_FOOTER_LINK_RE.test(text)) return false;
		}
		return true;
	};

	const isAuxiliaryFooterBlock = (el: Elem): boolean => {
		const tag = (el.tagName || "").toLowerCase();
		if (tag === "hr") return false;
		if (hasDisqualifyingStructure(el)) return false;
		const text = (el.textContent || "").replace(/\s+/g, " ").trim();
		if (!text || text.length > 220) return false;
		return TRAILING_ADDRESS_OR_COPYRIGHT_RE.test(text);
	};

	const toRemove: Elem[] = [];
	const pendingAux: Elem[] = [];
	let matchedStrongFooter = false;

	for (let i = children.length - 1; i >= 0; i--) {
		// Always leave at least one substantive leading block intact
		if (i === 0) break;
		const el = children[i];
		const tag = (el.tagName || "").toLowerCase();

		if (tag === "hr") {
			if (matchedStrongFooter) {
				toRemove.push(el);
			} else {
				pendingAux.push(el);
			}
			continue;
		}

		if (isStrongFooterBlock(el)) {
			matchedStrongFooter = true;
			if (pendingAux.length > 0) {
				toRemove.push(...pendingAux);
				pendingAux.length = 0;
			}
			toRemove.push(el);
			continue;
		}

		if (isAuxiliaryFooterBlock(el)) {
			if (matchedStrongFooter) {
				toRemove.push(el);
			} else {
				pendingAux.push(el);
			}
			continue;
		}

		break;
	}

	if (!matchedStrongFooter || toRemove.length === 0) return;

	// Final safety check: ensure remaining siblings still contain meaningful content
	const removedSet = new Set(toRemove);
	const remainingMeaningful = children.some((el) => {
		if (removedSet.has(el)) return false;
		const text = (el.textContent || "").replace(/\s+/g, " ").trim();
		return text.length > 0 || Boolean(el.querySelector("img, svg, pre, table, video, audio, math"));
	});
	if (!remainingMeaningful) return;

	for (const el of toRemove) {
		el.remove();
	}
}

export interface SanitizeOptions {
	baseUrl?: string | null;
	imageProxySecret?: string;
	proxySecret?: string;
	articleTitle?: string | null;
}

/**
 * Stage 2 streaming security & URL-rewrite pass via Cloudflare `HTMLRewriter`.
 * Exported so tests can verify the coordination contract with `article-dom.ts` directly.
 */
export async function applySecurityRewriter(html: string, options: SanitizeOptions = {}): Promise<string> {
	if (!html || !html.trim()) return "";
	const { baseUrl, imageProxySecret, proxySecret } = options;
	const effectiveProxySecret = imageProxySecret || proxySecret;

	const rewriter = new HTMLRewriter()
		.on(
			"script, style, iframe, object, embed, form, input, button, textarea, select, meta, link, base, noscript, foreignobject",
			{
				element(el) {
					el.remove();
				},
			},
		)
		.on("*", {
			element(el) {
				const tag = el.tagName.toLowerCase();
				const attrsToRemove: string[] = [];
				const attrsToSet: Array<[string, string]> = [];
				for (const [name, value] of el.attributes) {
					const lower = name.toLowerCase();
					if (
						lower.startsWith("on") ||
						lower === "style" ||
						lower === "srcdoc" ||
						lower === "formaction"
					) {
						attrsToRemove.push(name);
						continue;
					}
					if (lower === "xmlns") {
						const trimmedNs = value.trim();
						const isAllowedNs =
							(tag === "svg" && trimmedNs === "http://www.w3.org/2000/svg") ||
							(tag === "math" && trimmedNs === "http://www.w3.org/1998/Math/MathML");
						if (!isAllowedNs) {
							attrsToRemove.push(name);
						}
						continue;
					}
					if (lower === "id") {
						if (!isSafeScopedId(value)) {
							attrsToRemove.push(name);
						}
						continue;
					}
					if (lower === "dir") {
						const dirVal = value.trim().toLowerCase();
						if (dirVal !== "ltr" && dirVal !== "rtl" && dirVal !== "auto") {
							attrsToRemove.push(name);
						}
						continue;
					}
					if (lower === "lang") {
						if (!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(value.trim())) {
							attrsToRemove.push(name);
						}
						continue;
					}
					if (lower === "data-align") {
						const alignVal = value.trim().toLowerCase();
						if ((tag !== "td" && tag !== "th") || (alignVal !== "left" && alignVal !== "center" && alignVal !== "right")) {
							attrsToRemove.push(name);
						}
						continue;
					}
					if (lower === "data-thumb") {
						const resolvedThumb = resolveUrl(value, baseUrl);
						if (!resolvedThumb) {
							attrsToRemove.push(name);
						} else if (resolvedThumb !== value) {
							attrsToSet.push([name, resolvedThumb]);
						}
						continue;
					}
					if (lower === "href" || lower === "src" || lower === "xlink:href" || lower === "action") {
						if (isDangerousUriValue(value)) {
							attrsToRemove.push(name);
							continue;
						}
						// On non-<a> elements (e.g. SVG <use>), only allow safe in-document fragment refs
						if (tag !== "a" && (lower === "href" || lower === "xlink:href")) {
							if (!isSafeFragmentHref(decodeUrlEntities(value).trim())) {
								attrsToRemove.push(name);
							}
						}
					}
				}
				for (const attr of attrsToRemove) {
					el.removeAttribute(attr);
				}
				for (const [attr, val] of attrsToSet) {
					el.setAttribute(attr, val);
				}
			},
		})
		.on("a", {
			element(el) {
				const href = el.getAttribute("href");
				if (!href) return;
				const trimmed = decodeUrlEntities(href).trim();
				if (!trimmed) {
					el.removeAttribute("href");
					return;
				}
				if (trimmed.startsWith("#")) {
					if (isSafeFragmentHref(trimmed)) {
						el.setAttribute("href", trimmed);
						el.removeAttribute("target");
						el.removeAttribute("rel");
					} else {
						el.removeAttribute("href");
					}
					return;
				}
				if (/^mailto:/i.test(trimmed)) {
					if (isSafeMailtoHref(trimmed)) {
						el.setAttribute("href", trimmed);
						el.removeAttribute("target");
					} else {
						el.removeAttribute("href");
					}
					return;
				}
				const resolved = resolveUrl(trimmed, baseUrl);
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
					el.getAttribute("data-original-src") ||
					el.getAttribute("data-actualsrc") ||
					el.getAttribute("data-lazy-src");
				const width = el.getAttribute("width");
				const height = el.getAttribute("height");

				if (!rawSrc) {
					el.remove();
					return;
				}

				const decodedSrc = decodeUrlEntities(rawSrc).trim();
				if (!decodedSrc || isTrackingPixel(decodedSrc, width, height)) {
					el.remove();
					return;
				}

				const resolved = resolveUrl(decodedSrc, baseUrl, { allowInternalCid: true });
				if (!resolved) {
					el.remove();
					return;
				}

				if (
					effectiveProxySecret &&
					!/^data:image\//i.test(resolved) &&
					!isInternalCidImagePath(resolved)
				) {
					const proxied = await buildSignedImageProxyPath(resolved, effectiveProxySecret);
					el.setAttribute("src", proxied);
					el.setAttribute("data-original-src", resolved);
				} else {
					el.setAttribute("src", resolved);
				}

				el.removeAttribute("srcset");
				el.removeAttribute("sizes");
				el.removeAttribute("data-src");
				el.removeAttribute("data-original");
				el.removeAttribute("data-lazy-src");
				el.setAttribute("loading", "lazy");
				el.setAttribute("referrerpolicy", "no-referrer");
			},
		})
		.on("video", {
			element(el) {
				const poster = el.getAttribute("poster");
				if (poster) {
					const resolvedPoster = resolveUrl(poster, baseUrl);
					if (resolvedPoster) {
						el.setAttribute("poster", resolvedPoster);
					} else {
						el.removeAttribute("poster");
					}
				}
				const src = el.getAttribute("src");
				if (src) {
					const resolvedSrc = resolveUrl(src, baseUrl);
					if (resolvedSrc) el.setAttribute("src", resolvedSrc);
					else el.removeAttribute("src");
				}
				if (!el.hasAttribute("controls")) {
					el.setAttribute("controls", "");
				}
				if (!el.getAttribute("preload")) {
					el.setAttribute("preload", "metadata");
				}
				el.removeAttribute("autoplay");
			},
		})
		.on("audio", {
			element(el) {
				const src = el.getAttribute("src");
				if (src) {
					const resolvedSrc = resolveUrl(src, baseUrl);
					if (resolvedSrc) el.setAttribute("src", resolvedSrc);
					else el.removeAttribute("src");
				}
				if (!el.hasAttribute("controls")) {
					el.setAttribute("controls", "");
				}
				if (!el.getAttribute("preload")) {
					el.setAttribute("preload", "metadata");
				}
				el.removeAttribute("autoplay");
			},
		})
		.on("source", {
			element(el) {
				const src = el.getAttribute("src");
				if (src) {
					const resolvedSrc = resolveUrl(src, baseUrl);
					if (resolvedSrc) el.setAttribute("src", resolvedSrc);
					else el.removeAttribute("src");
				}
			},
		});

	const transformed = rewriter.transform(
		new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
	);
	return transformed.text();
}

/**
 * Two-stage HTML sanitizer:
 * 1. Structural DOM normalization via `linkedom` (unwraps newsletter layout tables,
 *    rescues `<noscript>` / lazy images, collapses code-highlight tables, strips polluting
 *    classes & legacy presentation attributes, converts safe iframes to embed cards).
 * 2. Streaming security & URL-rewrite pass via Cloudflare's native `HTMLRewriter`
 *    (strips scripts/event handlers, resolves relative URLs, strips tracking pixels,
 *    and optionally signs images through `/api/image-proxy` when a secret is explicitly passed).
 */
export async function sanitizeHtml(rawHtml: string, options: SanitizeOptions = {}): Promise<string> {
	if (!rawHtml || !rawHtml.trim()) return "";

	const { baseUrl, articleTitle } = options;

	let preNormalized = rawHtml;
	try {
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${rawHtml}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike, { articleTitle, baseUrl });
		if (document.body) {
			stripTrailingNewsletterFooterDom(document.body);
		}
		preNormalized = document.body?.innerHTML || rawHtml;
	} catch {
		preNormalized = rawHtml;
	}

	return applySecurityRewriter(preNormalized, options);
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

const NAMED_HTML_ENTITIES: Record<string, string> = {
	nbsp: " ",
	ensp: " ",
	emsp: " ",
	thinsp: " ",
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	mdash: "—",
	ndash: "–",
	hellip: "…",
	rsquo: "’",
	lsquo: "‘",
	rdquo: "”",
	ldquo: "“",
	bull: "•",
	middot: "·",
	copy: "©",
	reg: "®",
	trade: "™",
	times: "×",
	divide: "÷",
	plusmn: "±",
	larr: "←",
	rarr: "→",
	laquo: "«",
	raquo: "»",
};

export function decodeHtmlEntities(input: string): string {
	return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
		if (entity.startsWith("#x") || entity.startsWith("#X")) {
			const code = Number.parseInt(entity.slice(2), 16);
			if (Number.isFinite(code) && ((code >= 0x20 && code <= 0x10ffff) || code === 9 || code === 10)) {
				try {
					return String.fromCodePoint(code);
				} catch {
					return " ";
				}
			}
			return " ";
		}
		if (entity.startsWith("#")) {
			const code = Number.parseInt(entity.slice(1), 10);
			if (Number.isFinite(code) && ((code >= 0x20 && code <= 0x10ffff) || code === 9 || code === 10)) {
				try {
					return String.fromCodePoint(code);
				} catch {
					return " ";
				}
			}
			return " ";
		}
		const mapped = NAMED_HTML_ENTITIES[entity.toLowerCase()];
		return mapped !== undefined ? mapped : match;
	});
}

const NEWSLETTER_BOILERPLATE_RE =
	/(?:unsubscribe(?:\s+from|\s+here|\s+now|\s+at\s+any\s+time|\b)|manage\s+(?:your\s+)?(?:subscription|preferences|email)|update\s+(?:your\s+)?(?:preferences|subscription)|view\s+(?:this\s+(?:post|email)\s+)?(?:on\s+the\s+web|in\s+(?:your\s+)?browser)|you(?:'re|\s+are|\s+have)?\s+receiv(?:ed|ing)\s+this\s+email|no\s+longer\s+wish\s+to\s+receive|sent\s+via\s+(?:substack|beehiiv|convertkit|mailchimp)|(?:点击|点此)?(?:退订|取消订阅)|不想再收到(?:此|该)?邮件)/i;

function extractCodeLanguage(attrs: string): string {
	const classMatch = /(?:language|lang)-([a-zA-Z0-9_+#.-]+)/i.exec(attrs);
	if (classMatch?.[1]) return classMatch[1].toLowerCase();
	const dataLangMatch = /data-(?:lang|language)=["']([a-zA-Z0-9_+#.-]+)["']/i.exec(attrs);
	if (dataLangMatch?.[1]) return dataLangMatch[1].toLowerCase();
	return "";
}

function stripNewsletterFooterLines(text: string): string {
	const lines = text.split("\n");
	// Trim trailing boilerplate lines from the bottom up (stop at the first substantive paragraph)
	let end = lines.length;
	while (end > 0) {
		const line = lines[end - 1].trim();
		if (!line || line === "---") {
			end--;
			continue;
		}
		if (line.length <= 280 && NEWSLETTER_BOILERPLATE_RE.test(line)) {
			end--;
			continue;
		}
		break;
	}
	const trimmedLines = lines.slice(0, end);
	// Also strip isolated short boilerplate lines in the final 20% of the document
	const tailStart = Math.floor(trimmedLines.length * 0.8);
	return trimmedLines
		.filter((line, idx) => {
			if (idx < tailStart) return true;
			const trimmed = line.trim();
			return !(trimmed.length <= 240 && NEWSLETTER_BOILERPLATE_RE.test(trimmed));
		})
		.join("\n")
		.trim();
}

function sliceAtBoundary(text: string, maxLen: number, fromEnd = false): string {
	if (maxLen <= 0) return "";
	if (text.length <= maxLen) return text;
	if (!fromEnd) {
		const raw = text.slice(0, maxLen);
		const lastPara = raw.lastIndexOf("\n\n");
		if (lastPara >= maxLen * 0.7) return raw.slice(0, lastPara).trimEnd();
		const lastLine = raw.lastIndexOf("\n");
		if (lastLine >= maxLen * 0.75) return raw.slice(0, lastLine).trimEnd();
		const lastSpace = raw.lastIndexOf(" ");
		if (lastSpace >= maxLen * 0.85) return raw.slice(0, lastSpace).trimEnd();
		return raw.trimEnd();
	}
	const raw = text.slice(text.length - maxLen);
	const firstPara = raw.indexOf("\n\n");
	if (firstPara !== -1 && firstPara <= maxLen * 0.3) return raw.slice(firstPara + 2).trimStart();
	const firstLine = raw.indexOf("\n");
	if (firstLine !== -1 && firstLine <= maxLen * 0.25) return raw.slice(firstLine + 1).trimStart();
	const firstSpace = raw.indexOf(" ");
	if (firstSpace !== -1 && firstSpace <= maxLen * 0.15) return raw.slice(firstSpace + 1).trimStart();
	return raw.trimStart();
}

/**
 * Converts HTML into a structure-preserving, token-efficient Markdown-like context for LLM summarization:
 * - Preserves headings (`##`/`###`), blockquotes (`> `), and list items (`- `)
 * - Collapses `<pre><code>` blocks > 300 chars into `[Code: <lang>, ~<N> lines]`
 * - Decodes common named & numeric HTML entities
 * - Strips clearly-marked newsletter footer/unsubscribe boilerplate
 * - When exceeding `maxChars`, budgets Head (60%) + omitted Heading Outline + Tail (30%)
 */
export function htmlToLlmContext(html: string, maxChars = 9000): string {
	if (!html || !html.trim()) return "";

	let text = html
		.replace(/\u0000/g, "")
		// Drop non-content elements completely
		.replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n")
		// Drop <footer> blocks only when they clearly contain newsletter/unsubscribe boilerplate
		.replace(/<footer\b[^>]*>([\s\S]*?)<\/footer>/gi, (full, inner: string) =>
			NEWSLETTER_BOILERPLATE_RE.test(inner) ? "\n" : full,
		);

	// 1. Preserve or collapse <pre> / <pre><code> blocks before general tag stripping
	const codePlaceholders: string[] = [];
	text = text.replace(/<pre\b([^>]*)>([\s\S]*?)<\/pre>/gi, (_, preAttrs: string, inner: string) => {
		const codeTagMatch = /<code\b([^>]*)>/i.exec(inner);
		const lang = extractCodeLanguage(codeTagMatch?.[1] || "") || extractCodeLanguage(preAttrs || "");
		const codePlain = decodeHtmlEntities(
			inner
				.replace(/<br\s*\/?>/gi, "\n")
				.replace(/<[^>]+>/g, ""),
		).trim();

		if (!codePlain) return "\n";

		let replacement: string;
		if (codePlain.length > 300) {
			const lineCount = Math.max(1, codePlain.split(/\r?\n/).length);
			replacement = `[Code: ${lang || "snippet"}, ~${lineCount} lines]`;
		} else {
			replacement = `\`\`\`${lang}\n${codePlain}\n\`\`\``;
		}
		const idx = codePlaceholders.length;
		codePlaceholders.push(replacement);
		return `\n\n\u0000CODE${idx}\u0000\n\n`;
	});

	// 2. Preserve headings h1-h6 as ## / ### (defer entity decoding to step 5 to avoid double-decoding)
	text = text.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, levelStr: string, inner: string) => {
		const level = Number.parseInt(levelStr, 10);
		const prefix = level <= 2 ? "##" : "###";
		const headingText = inner
			.replace(/<[^>]+>/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return headingText ? `\n\n${prefix} ${headingText}\n\n` : "\n";
	});

	// 3. Preserve blockquotes as > lines (defer entity decoding to step 5)
	text = text.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner: string) => {
		const quoteBody = inner
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<\/(p|div|li)>/gi, "\n")
			.replace(/<[^>]+>/g, " ")
			.split("\n")
			.map((l) => l.replace(/[ \t]{2,}/g, " ").trim())
			.filter(Boolean)
			.map((l) => `> ${l}`)
			.join("\n");
		return quoteBody ? `\n\n${quoteBody}\n\n` : "\n";
	});

	// 4. Preserve list items, tables, paragraphs, and line breaks
	text = text
		.replace(/<li\b[^>]*>\s*(?:<p\b[^>]*>)?/gi, "\n- ")
		.replace(/<\/li>/gi, "\n")
		.replace(/<\/(td|th)>/gi, " | ")
		.replace(/<\/tr>/gi, "\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<hr\s*\/?>/gi, "\n---\n")
		.replace(/<\/(p|div|article|section|header|main|figure|figcaption|ul|ol|dl|dt|dd|table)>/gi, "\n\n")
		.replace(/<(p|div|article|section|header|main|figure|figcaption|ul|ol|dl|dt|dd|table|tr)\b[^>]*>/gi, "\n")
		.replace(/<[^>]+>/g, "");

	// 5. Decode HTML entities (single pass) and normalize whitespace
	text = decodeHtmlEntities(text)
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/^-[ \t]*\n+(?=(?!- |#{2,3} |> )\S)/gm, "- ")
		.replace(/^-[ \t]*$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	// 6. Restore code placeholders
	text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, idxStr: string) => codePlaceholders[Number(idxStr)] ?? "");

	// 7. Strip clearly-marked newsletter footer / unsubscribe boilerplate
	text = stripNewsletterFooterLines(text);

	const limit = Math.max(400, Math.floor(maxChars));
	if (text.length <= limit) return text;

	// 8. Budget Head (60%) + omitted Heading Outline + Tail (30%)
	const headBudget = Math.floor(limit * 0.6);
	const tailBudget = Math.floor(limit * 0.3);

	const head = sliceAtBoundary(text, headBudget, false);
	const tail = sliceAtBoundary(text, tailBudget, true);

	const middleStart = head.length;
	const middleEnd = Math.max(middleStart, text.length - tail.length);
	const middle = text.slice(middleStart, middleEnd);

	const middleHeadings = Array.from(middle.matchAll(/^#{2,3}\s+.+$/gm), (m) => m[0].trim());
	const outlineHeader = "\n\n[... middle omitted; section headings ...]\n";
	const tailSeparator = "\n\n[... end of article ...]\n\n";
	const plainSeparator = "\n\n[... middle omitted ...]\n\n";

	let combined: string;
	if (middleHeadings.length > 0) {
		const outlineBudget = limit - head.length - tail.length - outlineHeader.length - tailSeparator.length;
		if (outlineBudget >= 24) {
			const keptHeadings: string[] = [];
			let used = 0;
			for (const h of middleHeadings) {
				const nextLen = used + (keptHeadings.length > 0 ? 1 : 0) + h.length;
				if (nextLen > outlineBudget) break;
				keptHeadings.push(h);
				used = nextLen;
			}
			combined =
				keptHeadings.length > 0
					? `${head}${outlineHeader}${keptHeadings.join("\n")}${tailSeparator}${tail}`
					: `${head}${plainSeparator}${tail}`;
		} else {
			combined = `${head}${plainSeparator}${tail}`;
		}
	} else {
		combined = `${head}${plainSeparator}${tail}`;
	}

	if (combined.length <= limit) return combined;

	// Guarantee strict <= limit even when separator overhead slightly exceeds budget
	const overflow = combined.length - limit;
	const trimmedHead = sliceAtBoundary(head, Math.max(100, head.length - overflow), false);
	const fallback = `${trimmedHead}${plainSeparator}${tail}`;
	return fallback.length <= limit ? fallback : fallback.slice(0, limit).trimEnd();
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
