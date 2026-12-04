/**
 * Safe, zero-dependency block-level Markdown renderer for DigestView and prose previews.
 * Escapes all raw HTML to prevent XSS and restricts links to http://, https://, and mailto:.
 */

const SAFE_URL_PATTERN = /^(https?:\/\/|mailto:)/i;
const SAFE_INTERNAL_ARTICLE_PATH = /^\/(?:digest\/[A-Za-z0-9._~%-]+\/)?articles\/[A-Za-z0-9._~%-]+$/;

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function sanitizeUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	// Reject control characters or embedded whitespace that could smuggle schemes/attributes
	if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
	if (!SAFE_URL_PATTERN.test(trimmed) && !SAFE_INTERNAL_ARTICLE_PATH.test(trimmed)) return null;
	return escapeHtml(trimmed);
}

function applyEmphasis(escapedText: string): string {
	let out = escapedText;
	// Bold + Italic (***text***)
	out = out.replace(/\*\*\*([^\s*](?:[^*]*?[^\s*])?)\*\*\*/g, "<strong><em>$1</em></strong>");
	// Bold (**text** or __text__)
	out = out.replace(/\*\*([^\s*](?:[^*]*?[^\s*])?)\*\*/g, "<strong>$1</strong>");
	out = out.replace(/(?<![a-zA-Z0-9])__([^\s_](?:[^_]*?[^\s_])?)__(?![a-zA-Z0-9])/g, "<strong>$1</strong>");
	// Strikethrough (~~text~~)
	out = out.replace(/~~([^\s~](?:[^~]*?[^\s~])?)~~/g, "<del>$1</del>");
	// Italic (*text* or _text_)
	out = out.replace(/\*([^\s*](?:[^*]*?[^\s*])?)\*/g, "<em>$1</em>");
	out = out.replace(/(?<![a-zA-Z0-9])_([^\s_](?:[^_]*?[^\s_])?)_(?![a-zA-Z0-9])/g, "<em>$1</em>");
	return out;
}

/**
 * Safely renders inline Markdown (**bold**, *italic*, `code`, ~~del~~, and safe links) to HTML.
 * Escapes all raw HTML and restricts links to http://, https://, mailto:, and internal /articles/:id paths.
 */
export function renderInline(raw: string): string {
	if (!raw) return "";
	const sanitizedRaw = raw.replace(/\u0000/g, "");
	const placeholders: string[] = [];
	const pushPlaceholder = (html: string): string => {
		const id = placeholders.length;
		placeholders.push(html);
		return `\u0000MD${id}\u0000`;
	};

	const restorePlaceholders = (input: string): string => {
		let prev = input;
		for (let pass = 0; pass < 4; pass++) {
			const next = prev.replace(/\u0000MD(\d+)\u0000/g, (_, idxStr: string) => {
				const idx = Number(idxStr);
				return placeholders[idx] ?? "";
			});
			if (next === prev) break;
			prev = next;
		}
		return prev;
	};

	// 1. Extract inline code spans first so inner markdown characters are preserved verbatim
	let text = sanitizedRaw.replace(
		/(``+)([\s\S]+?)\1|`([^`]+)`/g,
		(_, multiTicks: string | undefined, multiCode: string | undefined, singleCode: string | undefined) => {
			const code = multiTicks ? (multiCode ?? "").trim() : (singleCode ?? "");
			return pushPlaceholder(`<code>${escapeHtml(code)}</code>`);
		},
	);

	// 2. Extract Markdown links [label](url), allowing one level of balanced parentheses in URLs
	text = text.replace(
		/\[([^\]]+)\]\(([^()\s]+(?:\([^()]*\)[^()\s]*)*)\)/g,
		(_, label: string, url: string) => {
			const safeUrl = sanitizeUrl(url);
			const renderedLabel = restorePlaceholders(applyEmphasis(escapeHtml(label)));
			if (!safeUrl) {
				return pushPlaceholder(renderedLabel);
			}
			const isExternal = /^https?:\/\//i.test(url.trim());
			const attrs = isExternal
				? `href="${safeUrl}" target="_blank" rel="noopener noreferrer"`
				: `href="${safeUrl}"`;
			return pushPlaceholder(`<a ${attrs}>${renderedLabel}</a>`);
		},
	);

	// 3. Escape remaining raw HTML and apply inline formatting
	const escaped = escapeHtml(text);
	const formatted = applyEmphasis(escaped);

	// 4. Restore placeholders
	return restorePlaceholders(formatted);
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/;
const HR_RE = /^ {0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/;
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/;
const UL_ITEM_RE = /^( *)([-*+])\s+(.*)$/;
const OL_ITEM_RE = /^( *)(\d+)[.)]\s+(.*)$/;

function isBlockStart(line: string): boolean {
	return (
		FENCE_OPEN_RE.test(line) ||
		HEADING_RE.test(line) ||
		HR_RE.test(line) ||
		BLOCKQUOTE_RE.test(line) ||
		UL_ITEM_RE.test(line) ||
		OL_ITEM_RE.test(line)
	);
}

function matchListItem(line: string): { indent: number; type: "ul" | "ol"; start: number; text: string } | null {
	const ulMatch = UL_ITEM_RE.exec(line);
	if (ulMatch) {
		return {
			indent: ulMatch[1].length,
			type: "ul",
			start: 1,
			text: ulMatch[3],
		};
	}
	const olMatch = OL_ITEM_RE.exec(line);
	if (olMatch) {
		return {
			indent: olMatch[1].length,
			type: "ol",
			start: Number.parseInt(olMatch[2], 10) || 1,
			text: olMatch[3],
		};
	}
	return null;
}

function parseList(lines: string[], startIndex: number): { html: string; nextIndex: number } {
	const first = matchListItem(lines[startIndex]);
	if (!first) return { html: "", nextIndex: startIndex + 1 };

	const listType = first.type;
	const baseIndent = first.indent;
	const startAttr = listType === "ol" && first.start !== 1 ? ` start="${first.start}"` : "";

	const itemsHtml: string[] = [];
	let i = startIndex;

	while (i < lines.length) {
		const item = matchListItem(lines[i]);
		if (!item || item.type !== listType || item.indent !== baseIndent) {
			break;
		}

		const itemBodyLines: string[] = [item.text];
		i++;

		// Gather continuation lines or indented sub-blocks belonging to this list item
		while (i < lines.length) {
			const line = lines[i];

			if (line.trim() === "") {
				// Look ahead: only consume blank line if followed by an indented line belonging to this item
				let peek = i + 1;
				while (peek < lines.length && lines[peek].trim() === "") peek++;
				if (peek < lines.length) {
					const nextLine = lines[peek];
					const nextIndent = nextLine.length - nextLine.trimStart().length;
					const nextItem = matchListItem(nextLine);
					if (nextIndent > baseIndent || (nextItem && nextItem.indent > baseIndent)) {
						itemBodyLines.push("");
						i++;
						continue;
					}
				}
				break;
			}

			const sibling = matchListItem(line);
			if (sibling && sibling.indent <= baseIndent) {
				break;
			}

			const lineIndent = line.length - line.trimStart().length;
			if (lineIndent > baseIndent) {
				const stripCount = Math.min(lineIndent, baseIndent + 2);
				itemBodyLines.push(line.slice(stripCount));
				i++;
				continue;
			}

			// Non-indented block start terminates the list
			if (isBlockStart(line)) {
				break;
			}

			// Lazy continuation line inside list item
			itemBodyLines.push(line.trim());
			i++;
		}

		// Render item body: if it has nested blocks (lists, blockquotes, fences, multiple paragraphs), render cleanly
		const hasSubBlock = itemBodyLines.slice(1).some((l) => l.trim() === "" || isBlockStart(l));
		if (!hasSubBlock) {
			const joined = itemBodyLines.map((l) => renderInline(l.trim())).join("<br />");
			itemsHtml.push(`<li>${joined}</li>`);
		} else {
			// Split leading inline lines from nested blocks
			const headLines: string[] = [];
			let splitAt = 0;
			while (splitAt < itemBodyLines.length) {
				const l = itemBodyLines[splitAt];
				if (splitAt > 0 && (l.trim() === "" || isBlockStart(l))) break;
				headLines.push(l);
				splitAt++;
			}
			const headHtml = headLines.map((l) => renderInline(l.trim())).join("<br />");
			const tailLines = itemBodyLines.slice(splitAt);
			const tailHtml = renderBlocks(tailLines);
			itemsHtml.push(`<li>${headHtml}${tailHtml}</li>`);
		}
	}

	return {
		html: `<${listType}${startAttr}>${itemsHtml.join("")}</${listType}>`,
		nextIndex: i,
	};
}

function renderBlocks(lines: string[]): string {
	const blocks: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];

		// Skip empty lines
		if (line.trim() === "") {
			i++;
			continue;
		}

		// 1. Fenced code block
		const fenceMatch = FENCE_OPEN_RE.exec(line);
		if (fenceMatch) {
			const fenceStr = fenceMatch[1];
			const fenceChar = fenceStr[0];
			const fenceLen = fenceStr.length;
			const langToken = fenceMatch[2].trim().split(/\s+/)[0] || "";
			const safeLang = /^[a-zA-Z0-9_+#.-]+$/.test(langToken) ? langToken : "";
			const codeLines: string[] = [];
			i++;
			const closeRe = new RegExp(`^ {0,3}${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
			while (i < lines.length && !closeRe.test(lines[i])) {
				codeLines.push(lines[i]);
				i++;
			}
			if (i < lines.length) i++; // consume closing fence
			const langAttr = safeLang ? ` class="language-${escapeHtml(safeLang)}"` : "";
			blocks.push(`<pre><code${langAttr}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
			continue;
		}

		// 2. Horizontal rule (checked before list items because `---` or `***` could look like bullets)
		if (HR_RE.test(line)) {
			blocks.push("<hr />");
			i++;
			continue;
		}

		// 3. ATX Heading (h1 ~ h6, full support for h1 ~ h4)
		const headingMatch = HEADING_RE.exec(line);
		if (headingMatch) {
			const level = Math.min(headingMatch[1].length, 6);
			const content = renderInline(headingMatch[2].trim());
			blocks.push(`<h${level}>${content}</h${level}>`);
			i++;
			continue;
		}

		// 4. Blockquote (supports single & nested quotes via recursive block parsing)
		if (BLOCKQUOTE_RE.test(line)) {
			const quoteLines: string[] = [];
			while (i < lines.length) {
				const qMatch = BLOCKQUOTE_RE.exec(lines[i]);
				if (qMatch) {
					quoteLines.push(qMatch[1]);
					i++;
				} else {
					break;
				}
			}
			blocks.push(`<blockquote>${renderBlocks(quoteLines)}</blockquote>`);
			continue;
		}

		// 5. Unordered / Ordered list (supports nested lists)
		if (matchListItem(line)) {
			const { html, nextIndex } = parseList(lines, i);
			if (html) blocks.push(html);
			i = nextIndex;
			continue;
		}

		// 6. Paragraph: collect until blank line or next block-level construct
		const paraLines: string[] = [];
		while (i < lines.length) {
			const current = lines[i];
			if (current.trim() === "") break;
			if (paraLines.length > 0 && isBlockStart(current)) break;
			paraLines.push(current.trim());
			i++;
		}
		if (paraLines.length > 0) {
			const paraHtml = paraLines.map((l) => renderInline(l)).join("<br />");
			blocks.push(`<p>${paraHtml}</p>`);
		}
	}

	return blocks.join("\n");
}

/**
 * Safely renders a Markdown document to semantic HTML.
 * All raw HTML is escaped, and links are restricted to http://, https://, and mailto:.
 */
export function renderMarkdownToHtml(markdown: string): string {
	if (!markdown || !markdown.trim()) return "";
	const normalized = markdown.replace(/\u0000/g, "").replace(/\r\n?/g, "\n");
	return renderBlocks(normalized.split("\n"));
}
