import { Readability } from "@mozilla/readability";
import type { FulltextMode } from "@rssctl/shared";
import { parseHTML } from "linkedom";
import { countEffectiveWords, htmlToMarkdown, htmlToPlainText } from "./markdown.js";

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
];

function parseCharsetFromContentType(contentType: string): string | null {
	const match = /charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;,]+))/i.exec(contentType);
	return (match?.[1] || match?.[2] || match?.[3] || "").trim() || null;
}

function sniffCharsetFromHtmlPrefix(bytes: Uint8Array): string | null {
	if (bytes.length === 0) return null;
	if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";

	const headBytes = bytes.subarray(0, Math.min(bytes.length, 4096));
	let headAscii = "";
	for (let i = 0; i < headBytes.length; i++) headAscii += String.fromCharCode(headBytes[i]);

	for (const match of headAscii.matchAll(/<meta\b[^>]*>/gi)) {
		const tag = match[0];
		const direct = /\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'>;/]+))/i.exec(tag);
		if (direct) {
			const c = (direct[1] || direct[2] || direct[3] || "").trim();
			if (c) return c;
		}
		if (/\bhttp-equiv\s*=\s*(?:"content-type"|'content-type'|content-type)\b/i.test(tag)) {
			const contentAttr = /\bcontent\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(tag);
			const c = parseCharsetFromContentType(contentAttr?.[1] || contentAttr?.[2] || "");
			if (c) return c;
		}
	}
	return null;
}

export function decodeHtmlResponse(buffer: ArrayBuffer, contentTypeHeader = ""): string {
	const bytes = new Uint8Array(buffer);
	if (bytes.byteLength === 0) return "";
	const charset = (
		parseCharsetFromContentType(contentTypeHeader) ||
		sniffCharsetFromHtmlPrefix(bytes) ||
		"utf-8"
	)
		.trim()
		.toLowerCase();
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		return new TextDecoder("utf-8").decode(bytes);
	}
}

export function isBlockedOrErrorPage(plainText: string, pageTitle?: string | null): boolean {
	const combined = `${pageTitle || ""}\n${plainText}`.trim();
	if (!combined) return true;
	if (BLOCKED_PAGE_PATTERNS.some((re) => re.test(combined))) return true;
	if (plainText.length < 800 && SHORT_BLOCKED_PAGE_PATTERNS.some((re) => re.test(combined))) return true;
	return false;
}

export function shouldAttemptFulltext(existingHtml: string, mode: FulltextMode, force = false): boolean {
	if (force) return true;
	if (mode === "off") return false;
	if (mode === "always") return true;
	const plain = htmlToPlainText(existingHtml);
	if (countEffectiveWords(plain) < 180) return true;
	return TRUNCATION_PATTERNS.some((re) => re.test(plain));
}

export interface ExtractedFulltext {
	html: string;
	markdown: string;
	title?: string;
	byline?: string | null;
	wordCount: number;
}

export async function fetchFulltext(
	articleUrl: string,
	options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<ExtractedFulltext | null> {
	const fetchFn = options.fetchImpl ?? fetch;
	const timeoutMs = options.timeoutMs ?? 20_000;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const res = await fetchFn(articleUrl, {
			signal: controller.signal,
			redirect: "follow",
			headers: {
				"User-Agent":
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
				Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
				"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
			},
		});
		if (!res.ok) return null;

		const contentType = res.headers.get("content-type") || "";
		if (contentType && !/html|xml|text/i.test(contentType)) return null;

		const rawHtml = decodeHtmlResponse(await res.arrayBuffer(), contentType);
		if (!rawHtml.trim()) return null;

		const { document } = parseHTML(rawHtml);
		try {
			const baseEl = document.createElement("base");
			baseEl.setAttribute("href", res.url || articleUrl);
			document.head?.insertBefore(baseEl, document.head.firstChild);
		} catch {
			// Ignore base injection errors
		}

		// Unlock hidden containers (e.g. WeChat #js_content)
		const jsContent = document.getElementById("js_content");
		if (jsContent) {
			jsContent.removeAttribute("style");
		}

		const reader = new Readability(document as unknown as Document);
		const parsed = reader.parse();
		if (!parsed?.content) return null;

		const plain = htmlToPlainText(parsed.content);
		if (isBlockedOrErrorPage(plain, parsed.title)) return null;

		const markdown = htmlToMarkdown(parsed.content);
		const wordCount = countEffectiveWords(markdown);
		if (wordCount < 20) return null;

		return {
			html: parsed.content,
			markdown,
			title: parsed.title || undefined,
			byline: parsed.byline || null,
			wordCount,
		};
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}
