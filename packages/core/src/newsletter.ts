import PostalMime from "postal-mime";
import { countEffectiveWords, createExcerpt, escapeHtmlText, htmlToMarkdown } from "./markdown.js";

export interface ParsedNewsletterEmail {
	senderAddress: string;
	senderName: string;
	virtualFeedUrl: string;
	subject: string;
	publishedAt: number;
	guid: string;
	contentHtml: string;
	contentMd: string;
	excerpt: string;
	wordCount: number;
}

function stripTrackingPixels(html: string): string {
	return html.replace(/<img\b[^>]*>/gi, (tag) => {
		const isOneByOne =
			/\b(?:width|height)\s*=\s*["']?1(?:px)?["']?/i.test(tag) ||
			/\/track\/open|open\.substack\.com\/o\/|list-manage\.com\/track\/open/i.test(tag);
		return isOneByOne ? "" : tag;
	});
}

export async function parseNewsletterRawEmail(
	rawEmail: Uint8Array | string,
	meta: { id: string; envelopeFrom?: string; receivedAt?: number },
): Promise<ParsedNewsletterEmail> {
	const parser = new PostalMime();
	const parsed = await parser.parse(rawEmail);

	const senderAddress = (parsed.from?.address || meta.envelopeFrom || "newsletter@unknown.local")
		.trim()
		.toLowerCase();
	const senderName = (parsed.from?.name || senderAddress.split("@")[0] || "Newsletter").trim();
	const subject = (parsed.subject || "Untitled Newsletter").trim();

	const rawHtml = parsed.html
		? stripTrackingPixels(parsed.html)
		: parsed.text
			? parsed.text
					.replace(/\r\n?/g, "\n")
					.split(/\n{2,}/)
					.map((p) => `<p>${escapeHtmlText(p.trim()).replace(/\n/g, "<br>")}</p>`)
					.join("\n")
			: "";

	const contentMd = htmlToMarkdown(rawHtml);
	const excerpt = createExcerpt(contentMd || rawHtml);
	const wordCount = countEffectiveWords(contentMd);

	const parsedDateMs = parsed.date ? Date.parse(parsed.date) : Number.NaN;
	const publishedAt = Number.isFinite(parsedDateMs)
		? Math.floor(parsedDateMs / 1000)
		: meta.receivedAt || Math.floor(Date.now() / 1000);

	return {
		senderAddress,
		senderName,
		virtualFeedUrl: `newsletter://${senderAddress}`,
		subject,
		publishedAt,
		guid: parsed.messageId?.trim() || `email:${meta.id}`,
		contentHtml: rawHtml,
		contentMd,
		excerpt,
		wordCount,
	};
}
