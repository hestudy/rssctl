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

const NEWSLETTER_BOILERPLATE_RE =
	/(?:unsubscribe(?:\s+from|\s+here|\s+now|\s+at\s+any\s+time|\b)|manage\s+(?:your\s+)?(?:subscription|preferences|email)|update\s+(?:your\s+)?(?:preferences|subscription)|view\s+(?:this\s+(?:post|email)\s+)?(?:on\s+the\s+web|in\s+(?:your\s+)?browser)|you(?:'re|\s+are|\s+have)?\s+receiv(?:ed|ing)\s+this\s+email|no\s+longer\s+wish\s+to\s+receive|sent\s+via\s+(?:substack|beehiiv|convertkit|mailchimp)|(?:点击|点此)?(?:退订|取消订阅)|不想再收到(?:此|该)?邮件)/i;

export function escapeHtmlText(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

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

export function htmlToPlainText(html: string): string {
	return decodeHtmlEntities(
		html
			.replace(/<(script|style|noscript|svg|template)[^>]*>[\s\S]*?<\/\1>/gi, " ")
			.replace(/<\/(p|div|li|h[1-6]|blockquote|tr|br|article|section)>/gi, "\n")
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<[^>]+>/g, " "),
	)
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

function extractCodeLanguage(attrs: string): string {
	const classMatch = /(?:language|lang)-([a-zA-Z0-9_+#.-]+)/i.exec(attrs);
	if (classMatch?.[1]) return classMatch[1].toLowerCase();
	const dataLangMatch = /data-(?:lang|language)=["']([a-zA-Z0-9_+#.-]+)["']/i.exec(attrs);
	if (dataLangMatch?.[1]) return dataLangMatch[1].toLowerCase();
	return "";
}

function stripNewsletterFooterLines(text: string): string {
	const lines = text.split("\n");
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

export interface HtmlToMarkdownOptions {
	maxChars?: number;
	collapseLongCode?: boolean;
	preserveLinks?: boolean;
}

/**
 * Converts HTML into clean, structure-preserving Markdown suitable for both
 * terminal reading and LLM/Agent ingestion.
 */
export function htmlToMarkdown(html: string, options: HtmlToMarkdownOptions = {}): string {
	if (!html || !html.trim()) return "";

	const collapseLongCode = options.collapseLongCode ?? false;
	const preserveLinks = options.preserveLinks ?? true;

	let text = html
		.replace(/\u0000/g, "")
		.replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n")
		.replace(/<footer\b[^>]*>([\s\S]*?)<\/footer>/gi, (full, inner: string) =>
			NEWSLETTER_BOILERPLATE_RE.test(inner) ? "\n" : full,
		);

	// 1. Preserve <pre> / <pre><code> blocks
	const codePlaceholders: string[] = [];
	text = text.replace(/<pre\b([^>]*)>([\s\S]*?)<\/pre>/gi, (_, preAttrs: string, inner: string) => {
		const codeTagMatch = /<code\b([^>]*)>/i.exec(inner);
		const lang = extractCodeLanguage(codeTagMatch?.[1] || "") || extractCodeLanguage(preAttrs || "");
		const codePlain = decodeHtmlEntities(inner.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).trim();
		if (!codePlain) return "\n";

		let replacement: string;
		if (collapseLongCode && codePlain.length > 400) {
			const lineCount = Math.max(1, codePlain.split(/\r?\n/).length);
			replacement = `[Code: ${lang || "snippet"}, ~${lineCount} lines]`;
		} else {
			replacement = `\`\`\`${lang}\n${codePlain}\n\`\`\``;
		}
		const idx = codePlaceholders.length;
		codePlaceholders.push(replacement);
		return `\n\n\u0000CODE${idx}\u0000\n\n`;
	});

	// 2. Inline code
	text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner: string) => {
		const plain = inner.replace(/<[^>]+>/g, "").trim();
		return plain ? `\`${plain}\`` : "";
	});

	// 3. Links
	if (preserveLinks) {
		text = text.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
			const label = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
			const trimmedHref = href.trim();
			if (!label) return "";
			if (!/^https?:\/\//i.test(trimmedHref) || label === trimmedHref) return label;
			return `[${label}](${trimmedHref})`;
		});
	}

	// 4. Headings
	text = text.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, levelStr: string, inner: string) => {
		const level = Math.min(6, Math.max(1, Number.parseInt(levelStr, 10)));
		const prefix = "#".repeat(Math.max(2, level));
		const headingText = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
		return headingText ? `\n\n${prefix} ${headingText}\n\n` : "\n";
	});

	// 5. Blockquotes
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

	// 6. Strong / Em
	text = text
		.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _t: string, inner: string) => {
			const content = inner.replace(/<[^>]+>/g, "").trim();
			return content ? `**${content}**` : "";
		})
		.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _t: string, inner: string) => {
			const content = inner.replace(/<[^>]+>/g, "").trim();
			return content ? `*${content}*` : "";
		});

	// 7. Lists, tables, paragraphs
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

	text = decodeHtmlEntities(text)
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/^-[ \t]*\n+(?=(?!- |#{2,6} |> )\S)/gm, "- ")
		.replace(/^-[ \t]*$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, idxStr: string) => codePlaceholders[Number(idxStr)] ?? "");
	text = stripNewsletterFooterLines(text);

	if (!options.maxChars) return text;
	return budgetMarkdownLength(text, options.maxChars);
}

/**
 * Budgets already-converted Markdown text to <= maxChars using Head (60%) + omitted heading outline + Tail (30%).
 */
export function budgetMarkdownLength(text: string, maxChars: number): string {
	const limit = Math.max(400, Math.floor(maxChars));
	if (text.length <= limit) return text;

	const headBudget = Math.floor(limit * 0.6);
	const tailBudget = Math.floor(limit * 0.3);
	const head = sliceAtBoundary(text, headBudget, false);
	const tail = sliceAtBoundary(text, tailBudget, true);
	const middle = text.slice(head.length, Math.max(head.length, text.length - tail.length));
	const middleHeadings = Array.from(middle.matchAll(/^#{2,4}\s+.+$/gm), (m) => m[0].trim());

	const outlineHeader = "\n\n[... middle omitted; section headings ...]\n";
	const tailSeparator = "\n\n[... end of article ...]\n\n";
	const plainSeparator = "\n\n[... middle omitted ...]\n\n";

	let combined: string;
	if (middleHeadings.length > 0) {
		const outlineBudget = limit - head.length - tail.length - outlineHeader.length - tailSeparator.length;
		if (outlineBudget >= 24) {
			const kept: string[] = [];
			let used = 0;
			for (const h of middleHeadings) {
				const nextLen = used + (kept.length > 0 ? 1 : 0) + h.length;
				if (nextLen > outlineBudget) break;
				kept.push(h);
				used = nextLen;
			}
			combined =
				kept.length > 0
					? `${head}${outlineHeader}${kept.join("\n")}${tailSeparator}${tail}`
					: `${head}${plainSeparator}${tail}`;
		} else {
			combined = `${head}${plainSeparator}${tail}`;
		}
	} else {
		combined = `${head}${plainSeparator}${tail}`;
	}

	if (combined.length <= limit) return combined;
	const overflow = combined.length - limit;
	const trimmedHead = sliceAtBoundary(head, Math.max(100, head.length - overflow), false);
	const fallback = `${trimmedHead}${plainSeparator}${tail}`;
	return fallback.length <= limit ? fallback : fallback.slice(0, limit).trimEnd();
}
